//! Restrict legacy readers to a single byte snapshot and their encoding tables.
use harmony_core::Error;
use harmony_generic::process::{CaptureError, Input, Runner};
use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};
use std::{
    fs::File,
    io::{Seek, Write},
    path::Path,
    time::Duration,
};
use tokio::process::Command;

use super::{Format, invalid, limit};

pub(super) fn read(format: Format, bytes: &[u8]) -> Result<String, Error> {
    let program = match format {
        Format::Doc | Format::Rtf => "/usr/bin/catdoc",
        Format::Xls => "/usr/bin/xls2csv",
        _ => return Err(invalid()),
    };
    let output = capture(
        program,
        bytes,
        &["-d", "utf-8", "/document"],
        4 * 1024 * 1024,
    )?;
    let output = String::from_utf8(output).map_err(|_| invalid())?;
    Ok(output.replace('\u{c}', "\n").replace("\r\n", "\n"))
}

pub(super) fn ppt_stream(file: &[u8], stream: &'static str, cap: usize) -> Result<Vec<u8>, Error> {
    capture(
        "/usr/bin/7z",
        file,
        &[
            "x",
            "-so",
            "-tCompound",
            "-spd",
            "-bd",
            "-bse0",
            "/document",
            stream,
        ],
        cap,
    )
}

fn capture(program: &str, bytes: &[u8], args: &[&str], cap: usize) -> Result<Vec<u8>, Error> {
    if !Path::new(program).is_file() || !Path::new("/usr/bin/bwrap").is_file() {
        return Err(Error::new(
            "document_decoder_unavailable",
            "Legacy Office reading requires the catdoc utilities or 7-Zip (for PPT), and Bubblewrap in /usr/bin.",
        ));
    }
    let mut file = File::from(
        memfd_create(
            "harmony-document",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )
        .map_err(|_| invalid())?,
    );
    file.write_all(bytes).map_err(|_| invalid())?;
    fcntl_add_seals(
        &file,
        SealFlags::SEAL | SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE,
    )
    .map_err(|_| invalid())?;
    file.rewind().map_err(|_| invalid())?;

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
        program,
        program,
        "--ro-bind-data",
        "0",
        "/document",
        "--dev",
        "/dev",
    ]);
    for path in [
        "/usr/lib",
        "/usr/lib64",
        "/lib",
        "/lib64",
        "/usr/share/catdoc",
        "/usr/libexec/7zip",
    ] {
        command.args(["--ro-bind-try", path, path]);
    }
    command
        .args(["--remount-ro", "/", "--", program])
        .args(args);
    command.env_clear().current_dir("/");
    // SAFETY: setrlimit is async-signal-safe; no allocation on the success path.
    unsafe {
        command.pre_exec(|| {
            let memory = libc::rlimit {
                rlim_cur: 256 * 1024 * 1024,
                rlim_max: 256 * 1024 * 1024,
            };
            let cpu = libc::rlimit {
                rlim_cur: 3,
                rlim_max: 3,
            };
            if libc::setrlimit(libc::RLIMIT_AS, &memory) < 0
                || libc::setrlimit(libc::RLIMIT_CPU, &cpu) < 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Runner::new()
        .map_err(|_| invalid())?
        .capture(command, Input::File(file), cap, Duration::from_secs(5))
        .map_err(|error| match error {
            CaptureError::OutputLimit => limit(),
            CaptureError::Timeout => Error::new(
                "document_timeout",
                "The isolated document reader exceeded its time limit.",
            ),
            _ => invalid(),
        })
}
