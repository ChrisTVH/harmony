//! Spawn a command with the selected pipe/PTY and isolation settings.
use super::{CapturedStdout, Input, Process, Shell, SpawnFailure, signal_group};
use crate::{isolation::Snapshot, workdir::WorkingDir};
use std::{
    collections::VecDeque,
    fs::File,
    io::{self, Read},
    os::{
        fd::{AsFd, AsRawFd, FromRawFd},
        unix::process::CommandExt,
    },
    process::{Command, Stdio},
    time::{Duration, Instant},
};

impl Process {
    pub(crate) fn spawn(
        command: &str,
        shell: Shell,
        cwd: &WorkingDir,
        snapshot: Option<&Snapshot>,
        timeout: Duration,
        tty: bool,
        capture_stdout: bool,
        network_origins: &[String],
    ) -> Result<Self, SpawnFailure> {
        let network = if network_origins.is_empty() {
            None
        } else {
            Some(crate::network::Broker::start(network_origins, timeout)?)
        };
        let (mut builder, pass) = match snapshot {
            Some(snapshot) => {
                let (mut builder, pass) = snapshot.command(cwd, tty, network.as_ref());
                if network.is_some() {
                    builder.args(["/run/harmony-registry/bridge", "--terminal-registry-bridge"]);
                }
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
            network,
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
