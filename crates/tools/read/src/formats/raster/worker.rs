//! Fixed ImageMagick invocations. No project mount, filesystem writes or network.
use std::{
    fs::File,
    io::{self, Seek},
    path::Path,
    time::Duration,
};

use harmony_core::Error;
use harmony_generic::process::{CaptureError, Input, Runner};
use tokio::process::Command;

use crate::media;

const MAGICK: &str = "/usr/bin/magick";
const BWRAP: &str = "/usr/bin/bwrap";
const LIMITS: &[&str] = &[
    "-regard-warnings",
    "-limit",
    "thread",
    "1",
    "-limit",
    "memory",
    "256MiB",
    "-limit",
    "map",
    "0",
    "-limit",
    "disk",
    "0",
];

pub(super) struct Worker(Runner);

impl Worker {
    pub(super) fn new() -> Result<Self, Error> {
        if !Path::new(MAGICK).is_file() || !Path::new(BWRAP).is_file() {
            return Err(Error::new(
                "raster_unavailable",
                "Raster preparation requires sandbox-capable Bubblewrap and ImageMagick 7 in /usr/bin.",
            ));
        }
        Runner::new().map(Self).map_err(|_| failed())
    }

    pub(super) fn probe(&self, input: &File, format: &str) -> Result<Vec<u8>, Error> {
        let mut args = vec!["identify"];
        args.extend(LIMITS);
        args.extend(["-ping", "-format", "%w %h\n", format]);
        self.capture(input.try_clone().map_err(|_| failed())?, &args, 32)
    }

    pub(super) fn convert(
        &self,
        input: File,
        format: &str,
        edge: u32,
        jpeg: bool,
    ) -> Result<Vec<u8>, Error> {
        let geometry = format!("{edge}x{edge}>");
        let mut args = LIMITS.to_vec();
        args.extend([
            format,
            "-auto-orient",
            "-colorspace",
            "sRGB",
            "-resize",
            &geometry,
            "-strip",
            "-depth",
            "8",
        ]);
        if jpeg {
            args.extend(["-sampling-factor", "4:4:4", "-quality", "92"]);
        } else {
            args.extend(["-define", "png:exclude-chunks=all"]);
        }
        args.extend([
            "-format",
            "%w %h\n",
            "-write",
            "info:-",
            if jpeg { "jpeg:-" } else { "png32:-" },
        ]);
        self.capture(input, &args, media::MAX_IMAGE as usize + 32)
    }

    fn capture(&self, mut input: File, args: &[&str], cap: usize) -> Result<Vec<u8>, Error> {
        input.rewind().map_err(|_| failed())?;
        let mut command = Command::new(BWRAP);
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
            MAGICK,
            MAGICK,
            "--ro-bind-data",
            "0",
            "/input",
            "--dev",
            "/dev",
        ]);
        for path in ["/usr/lib", "/usr/lib64", "/lib", "/lib64"] {
            command.args(["--ro-bind-try", path, path]);
        }
        command
            .args(["--remount-ro", "/", "--", MAGICK])
            .args(args)
            .env_clear()
            .current_dir("/");
        let parent = std::process::id() as libc::pid_t;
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
                ) < 0
                    || libc::getppid() != parent
                    || libc::setrlimit(libc::RLIMIT_AS, &memory) < 0
                    || libc::setrlimit(libc::RLIMIT_CPU, &cpu) < 0
                {
                    return Err(io::Error::other("Could not set raster process limits."));
                }
                Ok(())
            });
        }
        self.0.capture(command, Input::File(input), cap, Duration::from_secs(4))
            .map_err(|error| match error {
                CaptureError::OutputLimit => output_limit(),
                CaptureError::Timeout => Error::new("image_timeout", "Raster preparation exceeded its time limit."),
                CaptureError::Exit(_) => Error::new("invalid_image", "The raster could not be decoded inside the sandbox. Check the file, namespace support, and resource limits."),
                _ => failed(),
            })
    }
}

pub(super) fn output_limit() -> Error {
    Error::new(
        "image_output_limit",
        "Prepared image exceeds the 2 MiB output limit. Use standard detail or a smaller source.",
    )
}

fn failed() -> Error {
    Error::new(
        "image_read_failed",
        "Could not prepare the raster inside the sandbox.",
    )
}
