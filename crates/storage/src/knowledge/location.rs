//! Private per-project path, Git exclusion and ownership checks.
use std::{
    ffi::CString,
    fs::{self, DirBuilder, OpenOptions},
    io::{ErrorKind, Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::Path,
    process::{Command, Stdio},
};

use crate::{Error, Result, location::effective_user};
const IGNORE: &[u8] = b"/*\n";
const DB: &str = "knowledge.sqlite3";
fn missing(error: &std::io::Error) -> bool {
    error.kind() == ErrorKind::NotFound
}

fn private_file(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta)
            if meta.is_file()
                && meta.uid() == effective_user()
                && meta.nlink() == 1
                && meta.mode() & 0o077 == 0 =>
        {
            Ok(true)
        }
        Ok(_) => Err(Error::UnsafeLocation),
        Err(error) if missing(&error) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn create_file(path: &Path, text: &[u8]) -> Result<()> {
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
    {
        Ok(mut file) => {
            file.write_all(text)?;
            file.sync_all()?;
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn git_scope(root: &Path) -> Result<()> {
    // No Git directory means a standalone project. A broken Git checkout
    // fails closed rather than being mistaken for a standalone project.
    let mut has_git = false;
    for parent in root.ancestors() {
        match fs::symlink_metadata(parent.join(".git")) {
            Ok(_) => {
                has_git = true;
                break;
            }
            Err(error) if missing(&error) => {}
            Err(error) => return Err(error.into()),
        }
    }
    if !has_git {
        return Ok(());
    }
    let status = Command::new("/usr/bin/git")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .current_dir(root)
        .args([
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "--cached",
            "--error-unmatch",
            "--",
            ".harmony",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    // ls-files --error-unmatch exits 1 when no tracked path matches.
    if status.code() != Some(1) {
        return Err(Error::UnsafeLocation);
    }
    Ok(())
}

pub(super) fn project_database(root: &Path, create: bool) -> Result<Option<CString>> {
    if !root.is_absolute()
        || root.parent().is_none()
        || root.canonicalize()?.as_os_str() != root.as_os_str()
    {
        return Err(Error::UnsafeLocation);
    }
    let identity = fs::symlink_metadata(root)?;
    if !identity.is_dir() || identity.uid() != effective_user() || identity.mode() & 0o022 != 0 {
        return Err(Error::UnsafeLocation);
    }
    let folder = root.join(".harmony");
    if create {
        git_scope(root)?;
        match DirBuilder::new().mode(0o700).create(&folder) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    let metadata = match fs::symlink_metadata(&folder) {
        Ok(meta) => meta,
        Err(error) if !create && missing(&error) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_dir() || metadata.uid() != effective_user() || metadata.mode() & 0o077 != 0 {
        return Err(Error::UnsafeLocation);
    }
    let path = folder.join(DB);
    if !create && !private_file(&path)? {
        return Ok(None);
    }
    if !create {
        git_scope(root)?;
    }

    let guard = folder.join(".gitignore");
    if create {
        create_file(&guard, IGNORE)?;
    }
    if !private_file(&guard)? || !has_ignore_rule(&guard)? {
        return Err(Error::UnsafeLocation);
    }
    for suffix in ["-journal", "-wal", "-shm"] {
        private_file(&folder.join(format!("{DB}{suffix}")))?;
    }
    if create {
        create_file(&path, b"")?;
    }
    if !private_file(&path)? {
        return Err(Error::UnsafeLocation);
    }

    let current_root = fs::symlink_metadata(root)?;
    let current_folder = fs::symlink_metadata(folder)?;
    let same = |old: &fs::Metadata, new: &fs::Metadata| {
        new.is_dir()
            && old.dev() == new.dev()
            && old.ino() == new.ino()
            && old.uid() == new.uid()
            && old.mode() == new.mode()
    };
    if !same(&identity, &current_root) || !same(&metadata, &current_folder) {
        return Err(Error::UnsafeLocation);
    }
    CString::new(path.as_os_str().as_bytes())
        .map(Some)
        .map_err(|_| Error::UnsafeLocation)
}

fn has_ignore_rule(path: &Path) -> Result<bool> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(IGNORE.len() as u64 + 1)
        .read_to_end(&mut bytes)?;
    Ok(bytes == IGNORE)
}
