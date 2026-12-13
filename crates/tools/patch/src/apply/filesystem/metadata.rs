//! Reject metadata and name lookup rules the candidate cannot preserve safely.

use rustix::fd::AsFd;
use rustix::fs;
use rustix::io::Errno;

use super::{FsError, fs_error};

/// Existing files may only carry a SELinux label, which must match the
/// staged inode's label exactly before replacement. Other xattrs fail closed.
pub(super) fn source_label(file: impl AsFd) -> Result<Option<Vec<u8>>, FsError> {
    let mut names = [0; 4096];
    let count = fs::flistxattr(&file, &mut names[..]).map_err(fs_error)?;
    let mut label = None;
    for name in names[..count]
        .split(|&byte| byte == 0)
        .filter(|name| !name.is_empty())
    {
        if name != b"security.selinux" {
            return Err(FsError::Unsupported);
        }
        let mut value = [0; 1024];
        let count = fs::fgetxattr(&file, "security.selinux", &mut value[..]).map_err(fs_error)?;
        label = Some(value[..count].to_vec());
    }
    Ok(label)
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
