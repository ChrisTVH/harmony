//! Shared operator paths and ownership. No files are created here.
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use crate::{Error, Result};

unsafe extern "C" {
    fn geteuid() -> u32;
}

/// Resolves the operator's storage paths without creating or reading either file.
pub struct StoragePaths(PathBuf);

impl StoragePaths {
    pub fn resolve(harmony_home: &Path) -> Result<Self> {
        if !harmony_home.is_absolute() {
            return Err(Error::UnsafeLocation);
        }
        let home = harmony_home.canonicalize()?;
        let parent = fs::metadata(&home)?;
        if !parent.is_dir() || parent.uid() != effective_user() || parent.mode() & 0o022 != 0 {
            return Err(Error::UnsafeLocation);
        }
        Ok(Self(home))
    }

    pub fn preferences_toml(&self) -> PathBuf {
        self.0.join("preferences.toml")
    }

    pub fn sqlite_directory(&self) -> PathBuf {
        self.0.join("storage")
    }

    pub fn state_database(&self) -> PathBuf {
        self.sqlite_directory().join("state.sqlite3")
    }
}

pub(super) fn effective_user() -> u32 {
    // SAFETY: geteuid takes no arguments and returns the effective user ID.
    unsafe { geteuid() }
}
