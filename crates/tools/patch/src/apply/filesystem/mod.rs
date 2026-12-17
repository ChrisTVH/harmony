//! Descriptor-backed snapshots and workspace identity for candidate tests.

mod boundary;
mod directories;
mod metadata;
mod mutation;
mod snapshot;

use snapshot::{FileIdentity, check_entry, entry, read_image};
pub(crate) use snapshot::{Ownership, ParentIdentity, Snapshot};
#[cfg(test)]
use snapshot::{entry_handle, reopen};

use rustix::fd::OwnedFd;
use rustix::fs::{self, FlockOperation, Mode, OFlags, ResolveFlags};
use rustix::io::Errno;
use serde::Serialize;
use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const NO_LINKS: ResolveFlags = ResolveFlags::NO_SYMLINKS.union(ResolveFlags::NO_MAGICLINKS);
const CONFINED: ResolveFlags = NO_LINKS
    .union(ResolveFlags::BENEATH)
    .union(ResolveFlags::NO_XDEV);
const LOCK_WAIT: Duration = Duration::from_millis(500);
const ORDINARY_MODE: u32 = 0o777;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FsError {
    Outside,
    Boundary,
    Conflict,
    Limit,
    Denied,
    Unsupported,
    StagingUnverified,
    Io,
}

pub(crate) fn validate_path(path: &str) -> Result<(), FsError> {
    if harmony_core::workspace::sensitive_path(std::path::Path::new(path))
        || matches!(path.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
        || path.chars().any(|c| c == '\\' || c.is_control())
        || path.split('/').any(|part| {
            matches!(part, "" | "." | "..")
                || part.starts_with(".harmony-patch-")
                || [".git", ".hg", ".svn", ".bzr", ".jj"]
                    .iter()
                    .any(|admin| part.eq_ignore_ascii_case(admin))
        })
    {
        return Err(FsError::Outside);
    }
    Ok(())
}

/// The open directory description pins the authorized root and holds its flock.
pub(crate) struct Root {
    fd: OwnedFd,
    boundary: Option<boundary::Boundary>,
}

/// Read capability passed to the planner; no mutation methods are exposed.
pub(crate) struct WorkspaceReader<'a>(&'a Root);

impl WorkspaceReader<'_> {
    pub(crate) fn directory(&self, path: &str) -> Result<Option<ParentIdentity>, FsError> {
        self.0.directory(path)
    }

    pub(crate) fn read(&self, path: &str, limit: usize) -> Result<Snapshot, FsError> {
        self.0.read(path, limit)
    }
}

impl Root {
    pub(crate) fn fingerprint_identity(&self) -> Result<ParentIdentity, FsError> {
        fs::fstat(&self.fd)
            .map(|stat| ParentIdentity::of(&stat))
            .map_err(fs_error)
    }

    pub(crate) fn reader(&self) -> WorkspaceReader<'_> {
        WorkspaceReader(self)
    }

    pub(crate) fn boundary_fingerprint(&self) -> Option<impl Serialize + '_> {
        self.boundary.as_ref()
    }

    pub(crate) fn verify_boundary(&self, path: &Path) -> Result<(), FsError> {
        if let Some(expected) = &self.boundary {
            let actual = boundary::Boundary::verify(&self.fd, path)?;
            if expected != &actual {
                return Err(FsError::Boundary);
            }
        }
        Ok(())
    }

    pub(crate) fn open_external(path: &Path, expected: [u64; 2]) -> Result<Self, FsError> {
        let root = Self::open(path, false)?;
        let stat = fs::fstat(&root.fd).map_err(fs_error)?;
        if [stat.st_dev, stat.st_ino] != expected {
            return Err(FsError::Conflict);
        }
        Ok(root)
    }

    pub(crate) fn verify_same_root(&self, path: &Path) -> Result<(), FsError> {
        let fd = fs::openat2(
            fs::CWD,
            path,
            OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            NO_LINKS,
        )
        .map_err(open_error)?;
        let stat = fs::fstat(&fd).map_err(fs_error)?;
        if ParentIdentity::of(&stat) != self.fingerprint_identity()? {
            return Err(FsError::Conflict);
        }
        Ok(())
    }

    pub(crate) fn open(path: &Path, dedicated_tmpfs: bool) -> Result<Self, FsError> {
        if !path.is_absolute() {
            return Err(FsError::Outside);
        }
        // The operator's absolute root may itself be on another mount. Only
        // lookups below that descriptor are forbidden to cross mount points.
        let fd = fs::openat2(
            fs::CWD,
            path,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            NO_LINKS,
        )
        .map_err(open_error)?;
        let boundary = dedicated_tmpfs
            .then(|| boundary::Boundary::verify(&fd, path))
            .transpose()?;
        let start = Instant::now();
        loop {
            match fs::flock(&fd, FlockOperation::NonBlockingLockExclusive) {
                Ok(()) => return Ok(Self { fd, boundary }),
                Err(Errno::WOULDBLOCK | Errno::INTR) => {
                    let left = LOCK_WAIT.saturating_sub(start.elapsed());
                    if left.is_zero() {
                        return Err(FsError::Conflict);
                    }
                    std::thread::sleep(left.min(Duration::from_millis(10)));
                }
                Err(Errno::INVAL) => return Err(FsError::Unsupported),
                Err(err) => return Err(fs_error(err)),
            }
        }
    }

    pub(crate) fn read(&self, path: &str, limit: usize) -> Result<Snapshot, FsError> {
        let (parent_path, leaf) = split(path)?;
        let (parent, identity) = self.parent(parent_path)?;
        let file = read_image(&parent, leaf, limit)?;
        metadata::check_parent(&parent)?;
        self.check_parent(parent_path, &identity)?;
        check_entry(&parent, leaf, file.as_ref())?;
        Ok(Snapshot {
            parent: identity,
            file,
        })
    }

    fn parent(&self, path: &str) -> Result<(OwnedFd, ParentIdentity), FsError> {
        let dir =
            confined_open(&self.fd, path, OFlags::PATH | OFlags::DIRECTORY).map_err(open_error)?;
        let identity = ParentIdentity::of(&fs::fstat(&dir).map_err(fs_error)?);
        Ok((dir, identity))
    }

    fn check_parent(&self, path: &str, expected: &ParentIdentity) -> Result<(), FsError> {
        if &self.parent(path)?.1 != expected {
            return Err(FsError::Conflict);
        }
        Ok(())
    }
}

fn split(path: &str) -> Result<(&str, &str), FsError> {
    validate_path(path)?;
    Ok(path.rsplit_once('/').unwrap_or((".", path)))
}

fn confined_open(parent: &OwnedFd, path: &str, flags: OFlags) -> Result<OwnedFd, Errno> {
    fs::openat2(
        parent,
        path,
        flags | OFlags::CLOEXEC,
        Mode::empty(),
        CONFINED,
    )
}

fn temporary_name() -> String {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    format!(".harmony-patch-{}-{serial:x}", std::process::id())
}

fn open_error(err: Errno) -> FsError {
    match err {
        // The flags are fixed. No fallback may relax the kernel's guarantees.
        Errno::INVAL | Errno::TOOBIG => FsError::Unsupported,
        _ => fs_error(err),
    }
}

fn fs_error(err: Errno) -> FsError {
    match err {
        Errno::LOOP | Errno::XDEV | Errno::NOTDIR | Errno::ISDIR | Errno::NAMETOOLONG => {
            FsError::Outside
        }
        Errno::NOENT | Errno::EXIST | Errno::AGAIN | Errno::BUSY | Errno::STALE => {
            FsError::Conflict
        }
        Errno::ACCESS | Errno::PERM | Errno::ROFS => FsError::Denied,
        Errno::NOSYS | Errno::OPNOTSUPP => FsError::Unsupported,
        _ => FsError::Io,
    }
}

fn std_io_error(err: std::io::Error) -> FsError {
    Errno::from_io_error(&err).map_or(FsError::Io, fs_error)
}

#[cfg(test)]
mod tests;
