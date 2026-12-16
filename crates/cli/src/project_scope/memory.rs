//! Derive a local project identity from the opened launcher root.
//! Never reads checkout files or stores state.

use ring::digest::{Context, SHA256};
use rustix::fs::{Mode, OFlags, open};
use std::{
    fs::{self, File},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::PathBuf,
    time::UNIX_EPOCH,
};

const DOMAIN: &[u8] = b"harmony-memory-project\0";

pub fn memory_project_identity() -> Option<String> {
    if std::env::var("HARMONY_MEMORY_PROJECT_PROBE").as_deref() != Ok("1")
        || std::env::var("HARMONY_REQUIRE_READ_ROOT").as_deref() != Ok("1")
        || std::env::var("HARMONY_MCP_ONLY").as_deref() != Ok("0")
        || !harmony_core::permissions::LocalPolicy::load()
            .ok()?
            .is_named()
    {
        return None;
    }

    // Hold an opened directory while we compare it against the path again.
    // No checkout files, Git metadata, or configuration in the repo are read.
    let raw = PathBuf::from(std::env::var_os("HARMONY_READ_ROOT")?);
    let (root, cwd) = super::project_read_scope()?;
    if raw != root {
        return None;
    }
    let descriptor = open(
        &root,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .ok()?;
    let directory = File::from(descriptor);
    let bound = generation(&directory.metadata().ok()?)?;
    let process_cwd = fs::metadata(".").ok()?;
    let named_cwd = cwd.metadata().ok()?;
    if !named_cwd.is_dir()
        || process_cwd.dev() != named_cwd.dev()
        || process_cwd.ino() != named_cwd.ino()
        || super::project_read_scope()? != (root.clone(), cwd)
        || generation(&fs::symlink_metadata(&root).ok()?)? != bound
    {
        return None;
    }

    let mut hash = Context::new(&SHA256);
    hash.update(DOMAIN);
    let bytes = root.as_os_str().as_bytes();
    hash.update(&(bytes.len() as u64).to_be_bytes());
    hash.update(bytes);
    hash.update(&bound.0.to_be_bytes());
    hash.update(&bound.1.to_be_bytes());
    hash.update(&bound.2.to_be_bytes());
    Some(harmony_generic::encoding::hex_lower(hash.finish().as_ref()))
}

fn generation(metadata: &fs::Metadata) -> Option<(u64, u64, u128)> {
    if !metadata.is_dir() {
        return None;
    }
    // Without creation time, a reused device/inode pair could resurrect an
    // earlier binding at the exact same path. Reject rather than guess.
    let birth = metadata.created().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some((metadata.dev(), metadata.ino(), birth.as_nanos()))
}
