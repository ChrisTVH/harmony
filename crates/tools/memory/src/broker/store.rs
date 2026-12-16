//! Resolve and open the private operator database.
use harmony_storage::{Error, MemoryStore};
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

pub(super) fn harmony_home(home: &Path) -> harmony_storage::Result<PathBuf> {
    let pi = home.join(".pi");
    let harmony = pi.join("harmony");
    // The operator HOME is trusted; never follow links for the two Memory app components.
    let owner = fs::symlink_metadata(home)?.uid();
    if home.canonicalize()?.as_os_str() != home.as_os_str() {
        return Err(Error::UnsafeLocation);
    }
    for path in [home, pi.as_path(), harmony.as_path()] {
        let info = fs::symlink_metadata(path)?;
        if !info.is_dir() || info.uid() != owner || info.mode() & 0o022 != 0 {
            return Err(Error::UnsafeLocation);
        }
    }
    Ok(harmony)
}

pub(super) enum Open {
    Create,
    Existing,
    Read,
}

pub(super) fn db(home: &Path, access: Open) -> harmony_storage::Result<Option<MemoryStore>> {
    let harmony = match harmony_home(home) {
        Err(Error::Io(error))
            if !matches!(access, Open::Create) && error.kind() == io::ErrorKind::NotFound =>
        {
            return Ok(None);
        }
        other => other?,
    };
    match access {
        Open::Create => MemoryStore::open(&harmony).map(Some),
        Open::Existing => MemoryStore::open_existing(&harmony, false),
        Open::Read => MemoryStore::open_existing(&harmony, true),
    }
}
