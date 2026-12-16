//! Private database location and file ownership checks.
use std::{
    ffi::CString,
    fs::{self, DirBuilder, OpenOptions},
    io::ErrorKind,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
};

use crate::{Error, Result, StoragePaths, location::effective_user};

pub(super) enum File {
    Global,
    Project,
}

pub(super) fn database(paths: &StoragePaths, create: bool, kind: File) -> Result<CString> {
    let uid = effective_user();
    let root = paths.sqlite_directory();
    if create {
        match DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let directory = fs::symlink_metadata(&root)?;
    if !directory.is_dir() || directory.uid() != uid || directory.mode() & 0o077 != 0 {
        return Err(Error::UnsafeLocation);
    }
    let path = match kind {
        File::Global => paths.state_database(),
        File::Project => root.join("project-memory.sqlite3"),
    };
    if create {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let file = fs::symlink_metadata(&path)?;
    if !file.is_file() || file.uid() != uid || file.nlink() != 1 || file.mode() & 0o077 != 0 {
        return Err(Error::UnsafeLocation);
    }
    CString::new(path.as_os_str().as_bytes()).map_err(|_| Error::UnsafeLocation)
}
