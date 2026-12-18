//! Descriptor-checked identities and preimages used by review and mutation.
use super::{FsError, ORDINARY_MODE, confined_open, fs_error, metadata, open_error, std_io_error};
use rustix::{
    fd::OwnedFd,
    fs::{self, FileType, OFlags, Stat},
    io::Errno,
};
use serde::{Deserialize, Serialize};
use std::fs::File;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub(crate) parent: ParentIdentity,
    pub(crate) file: Option<FileImage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ParentIdentity {
    device: u64,
    inode: u64,
}

impl ParentIdentity {
    pub(super) fn of(stat: &Stat) -> Self {
        Self {
            device: stat.st_dev,
            inode: stat.st_ino,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct FileIdentity {
    pub(super) inode: ParentIdentity,
    mode: u32,
    pub(super) owner: Ownership,
    size: i64,
    modified: (i64, u32),
    changed: (i64, u32),
}

impl FileIdentity {
    pub(super) fn regular(stat: &Stat) -> Result<Self, FsError> {
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile || stat.st_nlink != 1 {
            return Err(FsError::Outside);
        }
        Ok(Self {
            inode: ParentIdentity::of(stat),
            mode: stat.st_mode,
            owner: Ownership::of(stat),
            size: stat.st_size,
            modified: (stat.st_mtime, stat.st_mtime_nsec as u32),
            changed: (stat.st_ctime, stat.st_ctime_nsec as u32),
        })
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ownership {
    pub(super) uid: u32,
    pub(super) gid: u32,
}

impl Ownership {
    pub(crate) fn placeholder() -> Self {
        Self {
            uid: u32::MAX,
            gid: u32::MAX,
        }
    }

    pub(super) fn of(stat: &Stat) -> Self {
        Self {
            uid: stat.st_uid,
            gid: stat.st_gid,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileImage {
    pub(crate) bytes: Vec<u8>,
    pub(crate) mode: u32,
    pub(crate) label: Option<Vec<u8>>,
    identity: FileIdentity,
}

impl FileImage {
    pub(crate) fn fingerprint_metadata(&self) -> impl Serialize + '_ {
        &self.identity
    }

    pub(crate) fn owner(&self) -> Ownership {
        self.identity.owner
    }
}

pub(super) fn entry_handle(
    parent: &OwnedFd,
    leaf: &str,
) -> Result<Option<(OwnedFd, FileIdentity)>, FsError> {
    // O_PATH inspects the types without opening a device or blocking on a FIFO.
    match confined_open(parent, leaf, OFlags::PATH) {
        Ok(fd) => {
            let identity = FileIdentity::regular(&fs::fstat(&fd).map_err(fs_error)?)?;
            Ok(Some((fd, identity)))
        }
        Err(Errno::NOENT) => Ok(None),
        Err(err) => Err(open_error(err)),
    }
}

pub(super) fn entry(parent: &OwnedFd, leaf: &str) -> Result<Option<FileIdentity>, FsError> {
    Ok(entry_handle(parent, leaf)?.map(|(_, identity)| identity))
}

pub(super) fn reopen(checked: &OwnedFd) -> Result<OwnedFd, FsError> {
    use harmony_generic::linux::descriptor::{ReopenError, reopen_readable};
    reopen_readable(checked, true).map_err(|error| match error {
        ReopenError::ProcUnavailable => FsError::Unsupported,
        ReopenError::InspectProc(error) => fs_error(error),
        ReopenError::Open(error) => open_error(error),
    })
}

pub(super) fn check_entry(
    parent: &OwnedFd,
    leaf: &str,
    expected: Option<&FileImage>,
) -> Result<(), FsError> {
    if entry(parent, leaf)?.as_ref() != expected.map(|image| &image.identity) {
        return Err(FsError::Conflict);
    }
    Ok(())
}

pub(super) fn read_image(
    parent: &OwnedFd,
    leaf: &str,
    limit: usize,
) -> Result<Option<FileImage>, FsError> {
    let Some((checked, identity)) = entry_handle(parent, leaf)? else {
        return Ok(None);
    };
    let size = u64::try_from(identity.size).map_err(|_| FsError::Io)?;
    if size > limit as u64 {
        return Err(FsError::Limit);
    }
    let file = File::from(reopen(&checked)?);
    let label = metadata::source_label(&file)?;
    let stat = || {
        fs::fstat(&file)
            .map_err(fs_error)
            .and_then(|stat| FileIdentity::regular(&stat))
    };
    if stat()? != identity {
        return Err(FsError::Conflict);
    }
    let bounded = harmony_generic::io::read_bounded(&file, limit).map_err(std_io_error)?;
    let bytes = bounded.bytes;
    if stat()? != identity || entry(parent, leaf)?.as_ref() != Some(&identity) {
        return Err(FsError::Conflict);
    }
    if bounded.exceeded {
        return Err(FsError::Limit);
    }
    if bytes.len() as u64 != size {
        return Err(FsError::Conflict);
    }
    Ok(Some(FileImage {
        bytes,
        mode: identity.mode & ORDINARY_MODE,
        label,
        identity,
    }))
}
