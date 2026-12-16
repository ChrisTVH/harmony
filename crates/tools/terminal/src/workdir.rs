//! Pin the authorized workspace and resolve working directories without leaving it.

use std::{
    fs::File,
    io,
    os::fd::{AsFd, OwnedFd},
    path::{Component, Path, PathBuf},
};

use rustix::fs::{Mode, OFlags, ResolveFlags, fstat, open, openat2};

const DIRECTORY: OFlags = OFlags::PATH.union(OFlags::DIRECTORY).union(OFlags::CLOEXEC);
const SAFE: ResolveFlags = ResolveFlags::BENEATH.union(ResolveFlags::NO_SYMLINKS);

pub(super) struct Workspace {
    root: PathBuf,
    slash: OwnedFd,
    anchor: OwnedFd,
}

pub(super) struct WorkingDir {
    relative: PathBuf,
    handle: OwnedFd,
    pub(super) display: String,
}

impl WorkingDir {
    pub(super) fn relative(&self) -> &Path {
        &self.relative
    }
}

impl AsFd for WorkingDir {
    fn as_fd(&self) -> std::os::fd::BorrowedFd<'_> {
        self.handle.as_fd()
    }
}

impl Workspace {
    pub(super) fn open(root: PathBuf) -> io::Result<Self> {
        let slash = open("/", DIRECTORY, Mode::empty())?;
        let path = root.strip_prefix("/").map_err(io::Error::other)?;
        let anchor = openat2(&slash, path, DIRECTORY, Mode::empty(), SAFE)?;
        Ok(Self {
            root,
            slash,
            anchor,
        })
    }

    pub(super) fn root(&self) -> &Path {
        &self.root
    }

    fn current_root(&self) -> io::Result<bool> {
        let path = self.root.strip_prefix("/").map_err(io::Error::other)?;
        let current = openat2(&self.slash, path, DIRECTORY, Mode::empty(), SAFE)?;
        same(&self.anchor, &current)
    }

    fn open_relative(&self, path: &Path) -> io::Result<OwnedFd> {
        Ok(openat2(
            &self.anchor,
            path,
            DIRECTORY,
            Mode::empty(),
            SAFE | ResolveFlags::NO_XDEV,
        )?)
    }

    pub(super) fn resolve(&self, path: &Path) -> io::Result<WorkingDir> {
        let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
        let path = if path.is_absolute() {
            path.strip_prefix(&self.root).map_err(|_| invalid())?
        } else {
            path
        };
        if !path
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
            || !self.current_root()?
        {
            return Err(invalid());
        }
        let relative: PathBuf = path
            .components()
            .filter_map(|c| match c {
                Component::Normal(part) => Some(part),
                _ => None,
            })
            .collect();
        let relative = if relative.as_os_str().is_empty() {
            PathBuf::from(".")
        } else {
            relative
        };
        let display_path = if relative == Path::new(".") {
            self.root.clone()
        } else {
            self.root.join(&relative)
        };
        let display = display_path
            .into_os_string()
            .into_string()
            .map_err(|_| invalid())?;
        let handle = self.open_relative(&relative)?;
        Ok(WorkingDir {
            relative,
            handle,
            display,
        })
    }

    pub(super) fn open_isolated_file(&self, path: &Path) -> io::Result<File> {
        use rustix::fs::FileType;
        let fd = openat2(
            &self.anchor,
            path,
            OFlags::PATH | OFlags::CLOEXEC,
            Mode::empty(),
            SAFE | ResolveFlags::NO_XDEV,
        )?;
        let info = fstat(&fd)?;
        if FileType::from_raw_mode(info.st_mode) != FileType::RegularFile || info.st_nlink != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        // Open the same pinned regular inode; never open a workspace device or FIFO.
        harmony_generic::linux::descriptor::reopen_readable(&fd, false)
            .map(File::from)
            .map_err(io::Error::from)
    }

    pub(super) fn still_current(&self, dir: &WorkingDir) -> bool {
        (|| {
            Ok::<_, io::Error>(
                self.current_root()? && same(&dir.handle, &self.open_relative(&dir.relative)?)?,
            )
        })()
        .unwrap_or(false)
    }
}

fn same(a: &OwnedFd, b: &OwnedFd) -> io::Result<bool> {
    let (a, b) = (fstat(a)?, fstat(b)?);
    Ok(a.st_dev == b.st_dev && a.st_ino == b.st_ino)
}
