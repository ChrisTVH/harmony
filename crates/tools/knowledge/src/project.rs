//! Identity of the verified project across preview and application.
use harmony_storage::Error as StorageError;
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Project {
    root: PathBuf,
    device: u64,
    inode: u64,
}

pub(crate) fn project_at(root: &Path) -> harmony_storage::Result<Project> {
    if !root.is_absolute() || root.canonicalize()? != root {
        return Err(StorageError::UnsafeLocation);
    }
    let meta = fs::symlink_metadata(root)?;
    if !meta.is_dir() {
        return Err(StorageError::UnsafeLocation);
    }
    Ok(Project {
        root: root.to_owned(),
        device: meta.dev(),
        inode: meta.ino(),
    })
}

pub(crate) fn unchanged(root: &Path, project: &Project) -> harmony_storage::Result<()> {
    if &project_at(root)? == project {
        Ok(())
    } else {
        Err(StorageError::Conflict)
    }
}
