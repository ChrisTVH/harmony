//! Linux descriptor helpers. Callers authorize paths and inspect file types.

use rustix::{
    fs::{self, Mode, OFlags},
    io::Errno,
};
use std::os::fd::{AsFd, AsRawFd, OwnedFd};

#[derive(Debug)]
pub enum ReopenError {
    ProcUnavailable,
    InspectProc(Errno),
    Open(Errno),
}

/// Open a readable handle to the same inode. The caller must have already
/// established that the pinned descriptor is safe to open for reading.
pub fn reopen_readable(checked: &impl AsFd, no_atime: bool) -> Result<OwnedFd, ReopenError> {
    let proc_fds = fs::open(
        "/proc/self/fd",
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|_| ReopenError::ProcUnavailable)?;
    if fs::fstatfs(&proc_fds)
        .map_err(ReopenError::InspectProc)?
        .f_type
        != fs::PROC_SUPER_MAGIC
    {
        return Err(ReopenError::ProcUnavailable);
    }
    let flags = OFlags::RDONLY
        | OFlags::CLOEXEC
        | if no_atime {
            OFlags::NOATIME
        } else {
            OFlags::empty()
        };
    fs::openat(
        &proc_fds,
        checked.as_fd().as_raw_fd().to_string(),
        flags,
        Mode::empty(),
    )
    .map_err(ReopenError::Open)
}

impl From<ReopenError> for std::io::Error {
    fn from(value: ReopenError) -> Self {
        match value {
            ReopenError::ProcUnavailable => Self::new(
                std::io::ErrorKind::Unsupported,
                "The procfs descriptor directory is unavailable.",
            ),
            ReopenError::InspectProc(errno) | ReopenError::Open(errno) => errno.into(),
        }
    }
}
