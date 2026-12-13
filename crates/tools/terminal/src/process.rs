use std::{
    collections::VecDeque,
    fs::File,
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::process::{CommandExt, ExitStatusExt},
    },
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

const RETAIN: usize = 64 * 1024;
const PAGE: usize = 8 * 1024;

enum Input {
    Pipe(std::process::ChildStdin),
    Pty(File),
}

impl Write for Input {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        match self {
            Self::Pipe(pipe) => pipe.write(data),
            Self::Pty(pty) => pty.write(data),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) struct Process {
    child: Child,
    inputs: Option<Input>,
    outputs: [Option<Box<dyn Read + Send>>; 2],
    buffered: VecDeque<u8>,
    dropped: u64,
    pub(super) exit: Option<ExitStatus>,
    pub(super) reason: Option<&'static str>,
    pub(super) deadline: Instant,
    pub(super) finished: Option<Instant>,
    pub(super) tty: bool,
}

impl Process {
    pub(super) fn spawn(
        command: &str,
        cwd: &Path,
        timeout: Duration,
        tty: bool,
    ) -> io::Result<Self> {
        let mut builder = Command::new("/bin/sh");
        builder.args(["-c", command]).current_dir(cwd).env_clear();
        for key in ["PATH", "HOME", "LANG", "LC_ALL", "TZ"] {
            if let Some(value) = std::env::var_os(key) {
                builder.env(key, value);
            }
        }
        let pty = if tty {
            let (master, slave) = open_pty()?;
            nonblocking(&master)?;
            builder
                .env("TERM", "xterm-256color")
                .stdin(slave.try_clone()?)
                .stdout(slave.try_clone()?)
                .stderr(slave);
            // SAFETY: only async-signal-safe syscalls between fork and exec.
            unsafe {
                builder.pre_exec(|| {
                    if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            Some((master.try_clone()?, master))
        } else {
            builder
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .process_group(0);
            None
        };
        let mut child = builder.spawn()?;
        drop(builder);
        let (inputs, outputs): (_, [Option<Box<dyn Read + Send>>; 2]) =
            if let Some((input, out)) = pty {
                (Input::Pty(input), [Some(Box::new(out)), None])
            } else {
                let input = child.stdin.take().expect("piped stdin");
                let out = child.stdout.take().expect("piped stdout");
                let err = child.stderr.take().expect("piped stderr");
                if let Err(error) = nonblocking(&input)
                    .and_then(|()| nonblocking(&out))
                    .and_then(|()| nonblocking(&err))
                {
                    signal_group(&child);
                    let _ = child.wait();
                    return Err(error);
                }
                (
                    Input::Pipe(input),
                    [Some(Box::new(out)), Some(Box::new(err))],
                )
            };
        Ok(Self {
            child,
            inputs: Some(inputs),
            outputs,
            buffered: VecDeque::new(),
            dropped: 0,
            exit: None,
            reason: None,
            deadline: Instant::now() + timeout,
            finished: None,
            tty,
        })
    }

    pub(super) fn tick(&mut self) {
        self.drain(8);
        if self.finished.is_some() {
            return;
        }
        if leader_exited(&self.child) {
            self.finish("exited");
        } else if Instant::now() >= self.deadline {
            self.finish("timed_out");
        }
    }

    pub(super) fn finish(&mut self, reason: &'static str) {
        if self.finished.is_some() {
            return;
        }
        // The unreaped leader pins its PID until the process group is signalled.
        signal_group(&self.child);
        self.exit = self.child.wait().ok();
        self.reason = Some(reason);
        self.finished = Some(Instant::now());
        self.inputs.take();
        self.drain(128);
        self.outputs = [None, None];
    }

    fn drain(&mut self, passes: usize) {
        let mut scratch = [0; 4096];
        for _ in 0..passes {
            let before = self.buffered.len() as u64 + self.dropped;
            for stream in &mut self.outputs {
                let Some(reader) = stream.as_mut() else {
                    continue;
                };
                match reader.read(&mut scratch) {
                    Ok(0) => *stream = None,
                    Ok(n) => {
                        let excess = (self.buffered.len() + n).saturating_sub(RETAIN);
                        self.buffered.drain(..excess);
                        self.dropped += excess as u64;
                        self.buffered.extend(&scratch[..n]);
                    }
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
                        ) => {}
                    Err(_) => *stream = None,
                }
            }
            if self.buffered.len() as u64 + self.dropped == before {
                break;
            }
        }
    }

    pub(super) fn send(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let Some(input) = &mut self.inputs else {
            return Err(io::ErrorKind::BrokenPipe.into());
        };
        // One nonblocking write. The response identifies the accepted byte prefix.
        input.write(bytes)
    }

    pub(super) fn close_input(&mut self) {
        self.inputs.take();
    }

    pub(super) fn snapshot(
        &mut self,
        session_id: &str,
        written: usize,
        input_status: &str,
    ) -> serde_json::Value {
        let count = self.buffered.len().min(PAGE);
        let mut output: Vec<_> = self.buffered.drain(..count).collect();
        // Keep a split UTF-8 suffix even if an earlier byte was invalid.
        // Binary output is otherwise decoded with loss.
        if self.finished.is_none() || !self.buffered.is_empty() {
            let tail = output.len().saturating_sub(3);
            if let Some(start) = (tail..output.len())
                .rev()
                .find(|&index| output[index] & 0xc0 != 0x80)
                && let Err(error) = std::str::from_utf8(&output[start..])
                && error.error_len().is_none()
            {
                for byte in output.drain(start..).rev() {
                    self.buffered.push_front(byte);
                }
            }
        }
        serde_json::json!({
            "session_id": session_id,
            "state": self.reason.unwrap_or("running"),
            "exit_code": self.exit.as_ref().and_then(ExitStatus::code),
            "signal": self.exit.as_ref().and_then(ExitStatusExt::signal),
            "output": String::from_utf8_lossy(&output),
            "more_output": !self.buffered.is_empty(),
            "dropped_bytes": std::mem::take(&mut self.dropped),
            "bytes_written": written,
            "input_status": input_status,
        })
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.finish("cancelled");
    }
}

fn nonblocking(fd: &impl AsRawFd) -> io::Result<()> {
    // SAFETY: fd is borrowed and valid during both calls.
    unsafe {
        let raw = fd.as_raw_fd();
        let flags = libc::fcntl(raw, libc::F_GETFL);
        if flags == -1 || libc::fcntl(raw, libc::F_SETFL, flags | libc::O_NONBLOCK) == -1 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn open_pty() -> io::Result<(File, File)> {
    let (mut master, mut slave) = (-1, -1);
    let size = libc::winsize {
        ws_row: 24,
        ws_col: 80,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: both outputs are writable; optional terminal attributes are null.
    unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &size,
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        let files = (File::from_raw_fd(master), File::from_raw_fd(slave));
        for fd in [master, slave] {
            if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) == -1 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(files)
    }
}

fn leader_exited(child: &Child) -> bool {
    // SAFETY: waitid initializes siginfo; WNOWAIT leaves the child unreaped.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        libc::waitid(
            libc::P_PID,
            child.id(),
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) == 0
            && info.si_pid() != 0
    }
}

fn signal_group(child: &Child) {
    // SAFETY: this child was made a process-group leader. The PID remains
    // reserved until wait(), including when the leader has already exited.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
}
