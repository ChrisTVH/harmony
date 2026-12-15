use harmony_core::{Error, permissions::LocalPolicy};
use std::{os::unix::fs::MetadataExt, path::Path, time::UNIX_EPOCH};

use super::model::Scope;

fn unavailable() -> Error {
    Error::new(
        "goal_scope",
        "Persistent goals require a verified physical project and a named launcher profile.",
    )
}

pub(super) fn current() -> Result<Scope, Error> {
    let policy = LocalPolicy::load()?;
    let profile = policy.profile_name().ok_or_else(unavailable)?;
    let (root, cwd) = crate::project_scope::project_read_scope().ok_or_else(unavailable)?;
    let scope = |path: &Path| -> Option<(u64, u64, u64, u32)> {
        let metadata = path.metadata().ok()?;
        if !metadata.is_dir() {
            return None;
        }
        let birth = metadata.created().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some((
            metadata.dev(),
            metadata.ino(),
            birth.as_secs(),
            birth.subsec_nanos(),
        ))
    };
    let identity = scope(&root).ok_or_else(unavailable)?;
    let current = scope(Path::new(".")).ok_or_else(unavailable)?;
    if scope(&cwd) != Some(current)
        || scope(&root) != Some(identity)
        || (root == cwd && identity != current)
    {
        return Err(unavailable());
    }
    Ok(Scope {
        root: root.to_str().ok_or_else(unavailable)?.to_owned(),
        device: identity.0,
        inode: identity.1,
        birth_seconds: identity.2,
        birth_nanos: identity.3,
        profile: profile.to_owned(),
    })
}
