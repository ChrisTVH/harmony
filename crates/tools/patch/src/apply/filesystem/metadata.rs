//! Reject metadata and name lookup rules the candidate cannot preserve safely.

use rustix::fd::AsFd;
use rustix::fs;
use rustix::io::Errno;

use super::{FsError, fs_error};

pub(super) fn check_source(file: impl AsFd) -> Result<(), FsError> {
    require_absent(file, "system.posix_acl_access")
}

pub(super) fn check_parent(parent: &rustix::fd::OwnedFd) -> Result<(), FsError> {
    let parent = fs::openat(
        parent,
        ".",
        fs::OFlags::RDONLY | fs::OFlags::DIRECTORY | fs::OFlags::CLOEXEC,
        fs::Mode::empty(),
    )
    .map_err(fs_error)?;
    let kind = fs::fstatfs(&parent).map_err(fs_error)?.f_type;
    // Linux UAPI: magic.h and fs.h. Unknown filesystems or inode flags
    // that cannot be queried are not assumed to have bytewise lookup.
    const CASEFOLD: u32 = 0x4000_0000;
    if !matches!(kind as u64, 0xEF53 | 0x58465342 | 0x9123683E | 0x01021994)
        || fs::ioctl_getflags(&parent)
            .map_err(|_| FsError::Unsupported)?
            .bits()
            & CASEFOLD
            != 0
    {
        return Err(FsError::Unsupported);
    }
    require_absent(&parent, "system.posix_acl_default")
}

fn require_absent(fd: impl AsFd, name: &str) -> Result<(), FsError> {
    match fs::fgetxattr_query(fd, name) {
        Err(Errno::NODATA) => Ok(()),
        Ok(_) => Err(FsError::Unsupported),
        Err(error) => Err(fs_error(error)),
    }
}
