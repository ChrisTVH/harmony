//! Verify that strict writes are scoped to an entire independent tmpfs.

use std::{ffi::OsStr, fs::File, os::unix::ffi::OsStrExt, path::Path};

use rustix::{
    fd::OwnedFd,
    fs::{self, AtFlags, StatxAttributes, StatxFlags},
};
use serde::Serialize;

use super::FsError;

const MOUNTINFO_LIMIT: usize = 1024 * 1024;
const TMPFS_MAGIC: u64 = 0x0102_1994;
// Linux 6.8; this ID cannot be recycled within the same boot.
const UNIQUE: StatxFlags = StatxFlags::from_bits_retain(0x4000);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Boundary {
    boot: String,
    unique_mount: u64,
}

impl Boundary {
    pub(super) fn verify(fd: &OwnedFd, path: &Path) -> Result<Self, FsError> {
        if fs::fstatfs(fd).map_err(|_| FsError::Boundary)?.f_type as u64 != TMPFS_MAGIC {
            return Err(FsError::Boundary);
        }
        let stat = fs::statx(fd, "", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID)
            .map_err(|_| FsError::Boundary)?;
        if stat.stx_mask & StatxFlags::MNT_ID.bits() == 0
            || !stat
                .stx_attributes_mask
                .contains(StatxAttributes::MOUNT_ROOT)
            || !stat.stx_attributes.contains(StatxAttributes::MOUNT_ROOT)
        {
            return Err(FsError::Boundary);
        }
        let unique =
            fs::statx(fd, "", AtFlags::EMPTY_PATH, UNIQUE).map_err(|_| FsError::Boundary)?;
        if unique.stx_mask & UNIQUE.bits() == 0 || unique.stx_mnt_id == 0 {
            return Err(FsError::Boundary);
        }
        let info = kernel_file("/proc/self/mountinfo", MOUNTINFO_LIMIT)?;
        let device = format!("{}:{}", stat.stx_dev_major, stat.stx_dev_minor);
        if !valid_mount(&info, stat.stx_mnt_id, &device, path) {
            return Err(FsError::Boundary);
        }
        let bytes = kernel_file("/proc/sys/kernel/random/boot_id", 64)?;
        let boot = std::str::from_utf8(&bytes)
            .map_err(|_| FsError::Boundary)?
            .trim();
        if boot.len() != 36 || !boot.bytes().all(|ch| ch.is_ascii_hexdigit() || ch == b'-') {
            return Err(FsError::Boundary);
        }
        Ok(Self {
            boot: boot.to_owned(),
            unique_mount: unique.stx_mnt_id,
        })
    }
}

fn kernel_file(path: &str, limit: usize) -> Result<Vec<u8>, FsError> {
    let file = File::open(path).map_err(|_| FsError::Boundary)?;
    if fs::fstatfs(&file).map_err(|_| FsError::Boundary)?.f_type != fs::PROC_SUPER_MAGIC {
        return Err(FsError::Boundary);
    }
    let bytes = harmony_generic::io::read_bounded(&file, limit).map_err(|_| FsError::Boundary)?;
    if bytes.exceeded {
        return Err(FsError::Boundary);
    }
    Ok(bytes.bytes)
}

fn valid_mount(table: &[u8], mount_id: u64, device: &str, path: &Path) -> bool {
    let id = mount_id.to_string();
    let mut matches = 0;
    for line in table
        .split(|&ch| ch == b'\n')
        .filter(|line| !line.is_empty())
    {
        let fields: Vec<_> = line.split(|&ch| ch == b' ').collect();
        let [found, _, dev, root, mountpoint, options, rest @ ..] = fields.as_slice() else {
            return false;
        };
        let Some(decoded) = decode(mountpoint) else {
            return false;
        };
        let target = Path::new(OsStr::from_bytes(&decoded));
        if *found != id.as_bytes() {
            // Reject aliases of this superblock visible here and nested mounts.
            if *dev == device.as_bytes() || target.starts_with(path) {
                return false;
            }
            continue;
        }
        // No optional mountinfo fields means no shared/slave propagation.
        if *dev != device.as_bytes()
            || *root != b"/"
            || target != path
            || !options.split(|&ch| ch == b',').any(|flag| flag == b"rw")
            || !matches!(rest, [b"-", b"tmpfs", _, _])
        {
            return false;
        }
        matches += 1;
    }
    matches == 1
}

fn decode(mut input: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len());
    while let Some((&ch, rest)) = input.split_first() {
        if ch == b'\\' {
            let encoded = rest.get(..3)?;
            out.push(match encoded {
                b"040" => b' ',
                b"011" => b'\t',
                b"012" => b'\n',
                b"134" => b'\\',
                _ => return None,
            });
            input = &rest[3..];
        } else {
            out.push(ch);
            input = rest;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_an_exact_private_tmpfs_root_without_visible_aliases_or_children() {
        let valid = "42 1 0:7 / /work\\040tree rw - tmpfs tmpfs rw\n";
        let path = Path::new("/work tree");
        assert!(valid_mount(valid.as_bytes(), 42, "0:7", path));
        assert!(!valid_mount(valid.as_bytes(), 42, "0:7", &path.join("sub")));
        assert!(!valid_mount(valid.as_bytes(), 43, "0:7", path));
        for changed in [
            valid.replace(" / /work", " /inner /work"),
            valid.replace(" rw -", " rw shared:2 -"),
            valid.replace(" rw -", " ro -"),
            valid.replace("tmpfs", "ext4"),
            format!("{valid}43 1 0:7 /inner /alias rw - tmpfs tmpfs rw\n"),
            format!("{valid}43 42 0:9 / /work\\040tree/nested rw - tmpfs tmpfs rw\n"),
        ] {
            assert!(
                !valid_mount(changed.as_bytes(), 42, "0:7", path),
                "{changed}"
            );
        }
    }
}
