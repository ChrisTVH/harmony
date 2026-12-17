use crate::{isolation::Snapshot, workdir::WorkingDir};

use std::{
    collections::VecDeque,
    fs::File,
    io::{self, Read, Write},
    os::{
        fd::{AsFd, AsRawFd, FromRawFd},
        unix::process::{CommandExt, ExitStatusExt},
    },
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

const RETAIN: usize = 64 * 1024;
const PAGE: usize = 8 * 1024;
const MAX_CAPTURE: usize = 8 * 1024;

#[derive(Default)]
struct CapturedStdout {
    bytes: Vec<u8>,
    complete: bool,
    overflow: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Shell {
    #[default]
    Sh,
    Bash,
}

impl Shell {
    pub(super) fn executable(self) -> &'static str {
        match self {
            Self::Sh => "/bin/sh",
            Self::Bash => "/bin/bash",
        }
    }
}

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

pub(super) enum SpawnFailure {
    BeforeStart,
    AfterStart,
}

impl From<io::Error> for SpawnFailure {
    fn from(_: io::Error) -> Self {
        Self::BeforeStart
    }
}

pub(super) struct Process {
    child: Child,
    inputs: Option<Input>,
    pending_input: VecDeque<u8>,
    written_input: u64,
    discarded_input: u64,
    eof_pending: bool,
    outputs: [Option<Box<dyn Read + Send>>; 2],
    buffered: VecDeque<u8>,
    dropped: u64,
    capture: Option<CapturedStdout>,
    pub(super) exit: Option<ExitStatus>,
    pub(super) reason: Option<&'static str>,
    pub(super) deadline: Instant,
    pub(super) finished: Option<Instant>,
    pub(super) tty: bool,
}

impl Process {
    pub(super) fn spawn(
        command: &str,
        shell: Shell,
        cwd: &WorkingDir,
        snapshot: Option<&Snapshot>,
        timeout: Duration,
        tty: bool,
        capture_stdout: bool,
    ) -> Result<Self, SpawnFailure> {
        let (mut builder, pass) = match snapshot {
            Some(snapshot) => {
                let (mut builder, pass) = snapshot.command(cwd, tty);
                builder.arg(shell.executable());
                (builder, pass)
            }
            None => (Command::new(shell.executable()), Vec::new()),
        };
        if shell == Shell::Bash {
            builder.args(["--noprofile", "--norc"]);
        }
        builder.args(["-c", command]).env_clear();
        let cwd_fd = cwd.as_fd().as_raw_fd();
        let parent = std::process::id() as libc::pid_t;
        let isolated = snapshot.is_some();
        for key in ["PATH", "HOME", "LANG", "LC_ALL", "TZ"]
            .into_iter()
            .filter(|_| !isolated)
        {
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
            Some((master.try_clone()?, master))
        } else {
            builder
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if !isolated {
                builder.process_group(0);
            }
            None
        };
        // SAFETY: cwd_fd stays open through spawn; only async-signal-safe syscalls run here.
        unsafe {
            builder.pre_exec(move || {
                if libc::prctl(
                    libc::PR_SET_PDEATHSIG,
                    libc::SIGKILL as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                ) < 0
                    || libc::getppid() != parent
                    || (!isolated && libc::fchdir(cwd_fd) < 0)
                    || ((tty || isolated) && libc::setsid() < 0)
                    || (tty && libc::ioctl(0, libc::TIOCSCTTY, 0) < 0)
                {
                    return Err(io::Error::last_os_error());
                }
                if isolated {
                    if libc::syscall(
                        libc::SYS_close_range,
                        3_u32,
                        u32::MAX,
                        libc::CLOSE_RANGE_CLOEXEC,
                    ) < 0
                    {
                        return Err(io::Error::last_os_error());
                    }
                    for &fd in &pass {
                        if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                    }
                }
                Ok(())
            });
        }
        let mut child = builder.spawn()?;
        drop(builder);
        let (inputs, outputs): (_, [Option<Box<dyn Read + Send>>; 2]) =
            if let Some((input, out)) = pty {
                (Input::Pty(input), [Some(Box::new(out)), None])
            } else {
                let input = child.stdin.take().expect("piped stdin");
                let out = child.stdout.take().expect("piped stdout");
                let err = child.stderr.take().expect("piped stderr");
                if nonblocking(&input)
                    .and_then(|()| nonblocking(&out))
                    .and_then(|()| nonblocking(&err))
                    .is_err()
                {
                    signal_group(&child);
                    let _ = child.wait();
                    return Err(SpawnFailure::AfterStart);
                }
                (
                    Input::Pipe(input),
                    [Some(Box::new(out)), Some(Box::new(err))],
                )
            };
        Ok(Self {
            child,
            inputs: Some(inputs),
            pending_input: VecDeque::new(),
            written_input: 0,
            discarded_input: 0,
            eof_pending: false,
            outputs,
            buffered: VecDeque::new(),
            dropped: 0,
            capture: capture_stdout.then(CapturedStdout::default),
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
        if self.reason.is_some() {
            self.reap_if_exited();
        } else if leader_exited(&self.child) {
            self.finish("exited");
        } else if Instant::now() >= self.deadline {
            self.finish("timed_out");
        } else {
            self.flush_input();
        }
    }

    pub(super) fn finish(&mut self, reason: &'static str) {
        if self.reason.is_some() {
            return;
        }
        // The unreaped leader pins its PID until the process group is signalled.
        signal_group(&self.child);
        self.reason = Some(reason);
        self.drop_input();
        self.reap_if_exited();
    }

    fn reap_if_exited(&mut self) {
        // The group has already been signalled. Reap without blocking
        // other sessions, even during shutdown.
        self.exit = match self.child.try_wait() {
            Ok(Some(status)) => Some(status),
            Err(error) if error.raw_os_error() == Some(libc::ECHILD) => None,
            _ => return,
        };
        self.finished = Some(Instant::now());
        self.drain(128);
        if let Some(capture) = &mut self.capture
            && (self.reason != Some("exited")
                || !self.exit.as_ref().is_some_and(ExitStatus::success))
        {
            capture.bytes = Vec::new();
        }
        self.outputs = [None, None];
    }

    fn drain(&mut self, passes: usize) {
        let mut scratch = [0; 4096];
        for _ in 0..passes {
            let before = self.buffered.len() as u64 + self.dropped;
            for (index, stream) in self.outputs.iter_mut().enumerate() {
                let Some(reader) = stream.as_mut() else {
                    continue;
                };
                match reader.read(&mut scratch) {
                    Ok(0) => {
                        *stream = None;
                        if index == 0
                            && let Some(capture) = &mut self.capture
                        {
                            capture.complete = true;
                        }
                    }
                    Ok(n) => {
                        if index == 0
                            && let Some(capture) = &mut self.capture
                            && !capture.overflow
                        {
                            if capture.bytes.len() + n <= MAX_CAPTURE {
                                capture.bytes.extend_from_slice(&scratch[..n]);
                            } else {
                                capture.bytes.clear();
                                capture.overflow = true;
                            }
                        }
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

    pub(super) fn input_total(&self) -> u64 {
        self.written_input
    }

    pub(super) fn enqueue(&mut self, bytes: Vec<u8>) -> (usize, &'static str) {
        if self.inputs.is_none() || self.eof_pending {
            return (0, "closed");
        }
        if !self.pending_input.is_empty() {
            return (0, "would_block");
        }
        // Accept the whole UTF-8 request or none of it. The worker retains a
        // byte-exact suffix after partial kernel writes, even mid-codepoint.
        let accepted = bytes.len();
        self.pending_input.extend(bytes);
        (accepted, "queued")
    }

    pub(super) fn request_eof(&mut self) -> &'static str {
        self.eof_pending = true;
        if self.pending_input.is_empty() {
            self.inputs.take();
            "closed"
        } else {
            "eof_queued"
        }
    }

    fn flush_input(&mut self) {
        if let Some(input) = &mut self.inputs
            && !self.pending_input.is_empty()
        {
            match flush_once(&mut self.pending_input, input) {
                Ok(n) => self.written_input += n as u64,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(_) => self.drop_input(),
            }
        }
        if self.eof_pending && self.pending_input.is_empty() {
            self.inputs.take();
        }
    }

    fn drop_input(&mut self) {
        self.inputs.take();
        self.discarded_input += self.pending_input.len() as u64;
        self.pending_input.clear();
    }

    fn state(&self) -> &'static str {
        match (self.reason, self.finished) {
            (Some(reason), Some(_)) => reason,
            (Some(_), None) => "stopping",
            _ => "running",
        }
    }

    pub(super) fn status(&self, session_id: &str) -> serde_json::Value {
        serde_json::json!({
            "session_id": session_id,
            "state": self.state(),
            "exit_code": self.exit.as_ref().and_then(ExitStatus::code),
            "signal": self.exit.as_ref().and_then(ExitStatusExt::signal),
        })
    }

    pub(super) fn take_stdout(&mut self, session_id: &str) -> serde_json::Value {
        let unavailable =
            |reason: &str| serde_json::json!({"session_id": session_id, "status": reason});
        if self.finished.is_none() {
            return unavailable("pending");
        }
        let Some(capture) = self.capture.take() else {
            return unavailable("unavailable");
        };
        if self.reason != Some("exited") || !self.exit.as_ref().is_some_and(ExitStatus::success) {
            return unavailable("unsuccessful");
        }
        if capture.overflow {
            return unavailable("oversized");
        }
        if !capture.complete {
            return unavailable("incomplete");
        }
        match String::from_utf8(capture.bytes) {
            Ok(text) if !text.contains('\0') => {
                serde_json::json!({"session_id": session_id, "status": "ready", "text": text})
            }
            _ => unavailable("invalid_text"),
        }
    }

    pub(super) fn redacted_status(&self, session_id: &str) -> serde_json::Value {
        serde_json::json!({
            "session_id": session_id,
            "state": self.state(),
            "output_redacted": true,
        })
    }

    pub(super) fn snapshot(
        &mut self,
        session_id: &str,
        accepted: usize,
        before: u64,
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
        let written = if accepted == 0 {
            0
        } else {
            (self.written_input - before).min(accepted as u64)
        };
        let status = if accepted > 0 && written == accepted as u64 {
            "sent"
        } else if (accepted > 0 || input_status == "eof_queued") && self.inputs.is_none() {
            "closed"
        } else {
            input_status
        };
        serde_json::json!({
            "session_id": session_id,
            "state": self.state(),
            "exit_code": self.exit.as_ref().and_then(ExitStatus::code),
            "signal": self.exit.as_ref().and_then(ExitStatusExt::signal),
            "output": String::from_utf8_lossy(&output),
            "more_output": has_output(&mut self.buffered, self.finished.is_some()),
            "dropped_bytes": std::mem::take(&mut self.dropped),
            "bytes_written": written,
            "input_status": status,
            "bytes_accepted": accepted,
            "pending_input_bytes": self.pending_input.len(),
            "discarded_input_bytes": self.discarded_input,
        })
    }
}

// A trailing fragment of a Unicode scalar needs another read, not another
// page. At EOF it becomes deliverable with the usual lossy decoding.
fn has_output(bytes: &mut VecDeque<u8>, finished: bool) -> bool {
    if bytes.is_empty() {
        return false;
    }
    if finished || bytes.len() > 3 {
        return true;
    }
    !matches!(std::str::from_utf8(bytes.make_contiguous()), Err(error)
        if error.valid_up_to() == 0 && error.error_len().is_none())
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

fn flush_once(queue: &mut VecDeque<u8>, writer: &mut impl Write) -> io::Result<usize> {
    let accepted = writer.write(queue.as_slices().0)?;
    queue.drain(..accepted);
    Ok(accepted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_output_needs_a_later_read_or_eof_not_an_immediate_poll() {
        let mut bytes = VecDeque::new();
        assert!(!has_output(&mut bytes, true));
        for &byte in &"🦀".as_bytes()[..3] {
            bytes.push_back(byte);
            assert!(!has_output(&mut bytes, false));
            assert!(has_output(&mut bytes, true));
        }
        bytes.push_back("🦀".as_bytes()[3]);
        assert!(has_output(&mut bytes, false));
        assert!(has_output(&mut VecDeque::from([0xff]), false));
        assert!(has_output(&mut VecDeque::from([b'x', 0xf0]), false));
    }

    struct ShortWriter(Vec<u8>);
    impl Write for ShortWriter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            let n = bytes.len().min(1);
            self.0.extend(&bytes[..n]);
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn retains_the_byte_suffix_of_utf8_after_a_short_write() {
        let data = "🦀 café\n".as_bytes();
        let mut queue = VecDeque::from(data.to_vec());
        let mut writer = ShortWriter(Vec::new());
        assert_eq!(flush_once(&mut queue, &mut writer).unwrap(), 1);
        assert_eq!(writer.0, data[..1]);
        while !queue.is_empty() {
            flush_once(&mut queue, &mut writer).unwrap();
        }
        assert_eq!(writer.0, data);
    }
}
