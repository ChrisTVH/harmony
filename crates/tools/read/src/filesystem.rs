use std::{
    fs::File,
    path::{Component, Path},
};

use harmony_core::Error;
use rustix::{
    fs::{FileType, Mode, OFlags, ResolveFlags, fstat, open, openat2},
    io::Errno,
};

pub(super) fn open_file_error() -> Error {
    Error::new("read_failed", "Could not read the workspace file.")
}

pub(super) fn open_file<P: AsRef<Path>>(path: P) -> Result<File, Error> {
    let path = path.as_ref();
    if path.as_os_str().is_empty()
        || path.as_os_str().len() > 4096
        || !path
            .components()
            .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
        || path
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(super::invalid(
            "Use a relative workspace path without parent components or .git.",
        ));
    }
    if harmony_core::workspace::sensitive_path(path) {
        return Err(Error::new(
            "sensitive_path",
            "Workspace policy blocks this file.",
        ));
    }
    let root = open(
        ".",
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| open_file_error())?;
    // Inspect the pinned inode before opening it for data. No FIFO or device is opened for I/O.
    let inode = openat2(
        &root,
        path,
        OFlags::PATH | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
    )
    .map_err(|e| match e {
        Errno::NOENT | Errno::NOTDIR => Error::new("file_not_found", "Workspace file not found."),
        Errno::LOOP | Errno::XDEV | Errno::AGAIN => Error::new(
            "unsafe_path",
            "Path must stay within the workspace without symlinks or mount crossings.",
        ),
        Errno::NOSYS => Error::new("read_unavailable", "Workspace read requires Linux openat2."),
        _ => open_file_error(),
    })?;
    let stat = fstat(&inode).map_err(|_| open_file_error())?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err(Error::new(
            "not_regular_file",
            "The path is not a regular file. Read does not list directories.",
        ));
    }
    if stat.st_nlink != 1 {
        return Err(Error::new(
            "unsafe_path",
            "Workspace read does not open hard-linked files.",
        ));
    }
    harmony_generic::io::descriptor::reopen_readable(&inode, false)
        .map(File::from)
        .map_err(|_| open_file_error())
}
