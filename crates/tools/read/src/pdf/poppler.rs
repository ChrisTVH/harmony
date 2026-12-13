//! Run fixed Poppler programs against a sealed descriptor with bounded resources.

use std::{
    fs::File,
    io::{self, Seek},
    time::Duration,
};

use harmony_core::Error;
use harmony_generic::process::{CaptureError, Input, Runner};
use tokio::process::Command;

pub(super) enum Program {
    Info,
    Text,
    Image,
}

impl Program {
    const fn path(&self) -> &'static str {
        match self {
            Self::Info => "/usr/bin/pdfinfo",
            Self::Text => "/usr/bin/pdftotext",
            Self::Image => "/usr/bin/pdftoppm",
        }
    }
}

pub(super) struct Reader(Runner);

impl Reader {
    pub(super) fn new() -> Result<Self, Error> {
        Runner::new().map(Self).map_err(|_| output_failed())
    }

    pub(super) fn run(
        &self,
        program: Program,
        args: &[&str],
        input: &mut File,
        cap: usize,
    ) -> Result<Vec<u8>, Error> {
        input.rewind().map_err(|_| output_failed())?;
        let input = input.try_clone().map_err(|_| output_failed())?;
        let parent = std::process::id() as libc::pid_t;
        if !std::path::Path::new(program.path()).is_file() {
            return Err(Error::new(
                "pdf_unavailable",
                "PDF support requires Poppler utilities in /usr/bin.",
            ));
        }
        let mut command = sandbox(program);
        command
            .args(args)
            .env_clear()
            .env("LC_ALL", "C")
            .current_dir("/");
        // SAFETY: only async-signal-safe syscalls are used after fork.
        unsafe {
            command.pre_exec(move || {
                let memory = libc::rlimit {
                    rlim_cur: 512 * 1024 * 1024,
                    rlim_max: 512 * 1024 * 1024,
                };
                let cpu = libc::rlimit {
                    rlim_cur: 3,
                    rlim_max: 3,
                };
                if libc::prctl(
                    libc::PR_SET_PDEATHSIG,
                    libc::SIGKILL as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                ) < 0
                    || libc::getppid() != parent
                    || libc::setrlimit(libc::RLIMIT_AS, &memory) < 0
                    || libc::setrlimit(libc::RLIMIT_CPU, &cpu) < 0
                {
                    return Err(io::Error::other("Could not set PDF process limits."));
                }
                Ok(())
            });
        }
        self.0.capture(command, Input::File(input), cap, Duration::from_millis(1_800))
            .map_err(|error| match error {
                CaptureError::Spawn(error) if error.kind() == io::ErrorKind::NotFound =>
                    Error::new("pdf_unavailable", "PDF support requires sandbox-capable Bubblewrap in /usr/bin."),
                CaptureError::OutputLimit => Error::new("pdf_output_limit", "PDF page or metadata exceeds its output limit."),
                CaptureError::Timeout => Error::new("pdf_timeout", "PDF processing exceeded its time limit."),
                CaptureError::Exit(_) => Error::new("pdf_read_failed", "PDF could not be read inside the sandbox. Check namespace support, PDF validity and resource limits."),
                _ => output_failed(),
            })
    }
}

fn sandbox(program: Program) -> Command {
    let mut command = Command::new("/usr/bin/bwrap");
    command.args([
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        "--setenv",
        "LC_ALL",
        "C",
        "--setenv",
        "HOME",
        "/nonexistent",
        "--cap-drop",
        "ALL",
        "--chdir",
        "/",
        "--ro-bind",
        program.path(),
        program.path(),
        "--dev",
        "/dev",
    ]);
    // Host libraries, fonts and Poppler data only. No workspace, home, /proc,
    // sockets or host networking. The sealed PDF arrives on the existing stdin.
    for path in [
        "/usr/lib",
        "/usr/lib64",
        "/lib",
        "/lib64",
        "/usr/share/poppler",
        "/usr/share/fonts",
        "/usr/share/fontconfig",
        "/etc/fonts",
    ] {
        command.args(["--ro-bind-try", path, path]);
    }
    command.args(["--remount-ro", "/", "--", program.path()]);
    command
}

fn output_failed() -> Error {
    Error::new("pdf_read_failed", "Could not prepare or read the PDF.")
}
