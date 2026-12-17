use harmony_core::{Error, permissions::Effect};
use harmony_generic::io::read_bounded;
use rustix::{
    fd::OwnedFd,
    fs::{self, Mode, OFlags, ResolveFlags},
    io::Errno,
};
use std::path::{Component, Path};

pub(crate) const MAX_PATH: usize = 4096;

pub(crate) fn invalid() -> Error {
    Error::new(
        "invalid_request",
        "Use a relative workspace path without parent components or .git.",
    )
}

pub(crate) fn bad_params() -> Error {
    Error::new("invalid_request", "Invalid workspace discovery parameters.")
}

pub(crate) fn denied(error: Errno) -> Error {
    match error {
        Errno::LOOP | Errno::XDEV | Errno::AGAIN => Error::new(
            "unsafe_path",
            "Discovery does not follow symlinks or cross mounts.",
        ),
        Errno::NOSYS => Error::new(
            "discovery_unavailable",
            "Workspace discovery requires openat2.",
        ),
        Errno::NOENT | Errno::NOTDIR => Error::new("path_not_found", "Workspace path not found."),
        _ => Error::new(
            "discovery_failed",
            "The workspace entry could not be opened.",
        ),
    }
}

pub(crate) fn normalize(path: &str) -> Result<String, Error> {
    if path.is_empty() || path.len() > MAX_PATH || path.as_bytes().contains(&0) {
        return Err(invalid());
    }
    if harmony_core::workspace::sensitive_path(Path::new(path)) {
        return Err(Error::new(
            "sensitive_path",
            "Workspace policy blocks this path.",
        ));
    }
    let mut parts = Vec::new();
    for part in Path::new(path).components() {
        match part {
            Component::Normal(part) if !part.eq_ignore_ascii_case(".git") => {
                parts.push(part.to_str().ok_or_else(invalid)?)
            }
            Component::CurDir => {}
            _ => return Err(invalid()),
        }
    }
    if parts.is_empty() {
        Ok(".".into())
    } else {
        Ok(parts.join("/"))
    }
}

pub(crate) struct Workspace {
    root: OwnedFd,
    policy: harmony_core::permissions::LocalPolicy,
    secondary_list: Option<crate::scope::SecondaryList>,
}

impl Workspace {
    pub(crate) fn open() -> Result<Self, Error> {
        Self::open_mode(None)
    }

    pub(crate) fn open_listing() -> Result<Self, Error> {
        Self::open_mode(Some(false))
    }

    pub(crate) fn open_search() -> Result<Self, Error> {
        Self::open_mode(Some(true))
    }

    fn open_mode(allowed_secondary_mode: Option<bool>) -> Result<Self, Error> {
        if let Some(raw) = std::env::var_os(crate::SCOPE_ENV) {
            let (root, policy, secondary_list) = crate::scope::open(&raw, allowed_secondary_mode)?;
            return Ok(Self {
                root,
                policy,
                secondary_list,
            });
        }
        let policy = harmony_core::permissions::LocalPolicy::load_workspace(None)?;
        fs::open(
            ".",
            OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map(|root| Self {
            root,
            policy,
            secondary_list: None,
        })
        .map_err(denied)
    }

    pub(crate) fn visible(&self, path: &str) -> bool {
        if let Some(child) = &self.secondary_list {
            return ["discover", "read"].into_iter().all(|action| {
                self.policy
                    .secondary_workspace_path(action, path, &child.limits)
                    .is_ok()
            });
        }
        self.policy.workspace_path("discover", path).is_ok()
            && self.policy.workspace_path("read", path).is_ok()
    }

    /// Call only for a child of a directory already opened through this workspace.
    pub(crate) fn visible_child(&self, path: &str) -> bool {
        if let Some(child) = &self.secondary_list {
            return ["discover", "read"].into_iter().all(|action| {
                self.policy
                    .secondary_workspace_child(action, path, &child.limits)
                    .is_ok()
            });
        }
        self.policy.workspace_child("discover", path).is_ok()
            && self.policy.workspace_child("read", path).is_ok()
    }

    pub(crate) fn is_secondary_listing(&self) -> bool {
        self.secondary_list.is_some()
    }

    pub(crate) fn check_listing_scope(&self, path: &str, limit: usize) -> Result<(), Error> {
        if let Some(child) = &self.secondary_list
            && (limit > 16 || !child.directories.iter().any(|allowed| allowed == path))
        {
            return Err(Error::new(
                "permission_denied",
                "Directory page is outside the approved secondary scope.",
            ));
        }
        Ok(())
    }

    pub(crate) fn is_secondary_search(&self) -> bool {
        self.secondary_list
            .as_ref()
            .is_some_and(|child| child.recursive)
    }

    pub(crate) fn check_search_scope(
        &self,
        path: &str,
        limit: usize,
        hidden: bool,
    ) -> Result<(), Error> {
        if let Some(child) = &self.secondary_list
            && (!child.recursive
                || hidden
                || limit > 16
                || !child.directories.iter().any(|allowed| allowed == path)
                || !self.visible(path))
        {
            return Err(Error::new(
                "permission_denied",
                "Search is outside the approved secondary scope.",
            ));
        }
        Ok(())
    }

    pub(crate) fn directory(&self, path: &str) -> Result<fs::Dir, Error> {
        let fd = self.open_entry(path, OFlags::RDONLY | OFlags::DIRECTORY)?;
        fs::Dir::new(fd).map_err(denied)
    }

    pub(crate) fn readable_directory(&self, path: &str) -> Result<OwnedFd, Error> {
        self.open_entry(path, OFlags::RDONLY | OFlags::DIRECTORY)
    }

    /// An approved listing may settle only Discover at this exact directory.
    pub(crate) fn review_directory(&self, path: &str) -> Result<OwnedFd, Error> {
        self.policy.workspace_path("read", path)?;
        if self.policy.workspace_leaf_effect("discover", path)? != Effect::Ask {
            return Err(Error::new(
                "list_review_unavailable",
                "Only an exact directory with a discovery ask rule can be reviewed.",
            ));
        }
        self.open_scoped(path, OFlags::RDONLY | OFlags::DIRECTORY)
    }

    pub(crate) fn protected_review(&self, path: &str) -> bool {
        self.policy.workspace_protected_review("discover", path)
            || self.policy.workspace_protected_review("read", path)
    }

    pub(crate) fn standing_scope(&self, path: &str) -> Option<serde_json::Value> {
        self.policy.workspace_standing_scope("discover", path)
    }

    pub(crate) fn open_entry(&self, path: &str, flags: OFlags) -> Result<OwnedFd, Error> {
        if let Some(child) = &self.secondary_list {
            for action in ["discover", "read"] {
                self.policy
                    .secondary_workspace_path(action, path, &child.limits)?;
            }
        } else {
            self.policy.workspace_path("discover", path)?;
            self.policy.workspace_path("read", path)?;
        }
        self.open_scoped(path, flags)
    }

    fn open_scoped(&self, path: &str, flags: OFlags) -> Result<OwnedFd, Error> {
        self.resolve(path, flags).map_err(denied)
    }

    fn resolve(&self, path: &str, flags: OFlags) -> Result<OwnedFd, Errno> {
        fs::openat2(
            &self.root,
            path,
            flags | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
        )
    }

    /// Only for a visible child of an opened, authorized directory.
    pub(crate) fn entry_type(&self, path: &str, kind: fs::FileType) -> Result<fs::FileType, Error> {
        if kind != fs::FileType::Unknown {
            return Ok(kind);
        }
        let fd = self.open_scoped(path, OFlags::PATH | OFlags::NOFOLLOW)?;
        Ok(fs::FileType::from_raw_mode(
            fs::fstat(&fd).map_err(denied)?.st_mode,
        ))
    }

    pub(crate) fn ignore_contents(&self, path: &str) -> Result<Option<Vec<u8>>, Error> {
        let unavailable = || {
            Error::new(
                "ignore_policy_unavailable",
                "Cannot verify this tree's ignore rules under the local policy.",
            )
        };
        if !self.visible(path) {
            return Err(unavailable());
        }
        let descriptor = match self.resolve(path, OFlags::PATH) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(_) => return Err(unavailable()),
        };
        let before = fs::fstat(&descriptor).map_err(|_| unavailable())?;
        let file = Self::checked_file(descriptor).map_err(|_| unavailable())?;
        let loaded = read_bounded(&file, 64 * 1024).map_err(|_| unavailable())?;
        let after = fs::fstat(&file).map_err(|_| unavailable())?;
        // An editor can replace a rule file while the checked descriptor still
        // refers to its former inode. Never use a mixed or detached snapshot.
        let current = self
            .resolve(path, OFlags::PATH)
            .map_err(|_| unavailable())?;
        let at_path = fs::fstat(&current).map_err(|_| unavailable())?;
        if loaded.exceeded {
            return Err(Error::new(
                "invalid_ignore",
                "A workspace .gitignore could not be read within its limits.",
            ));
        }
        if before.st_size != loaded.bytes.len() as i64
            || !same_ignore_revision(&before, &after)
            || !same_ignore_revision(&before, &at_path)
        {
            return Err(unavailable());
        }
        Ok(Some(loaded.bytes))
    }

    pub(crate) fn regular(&self, path: &str) -> Result<std::fs::File, Error> {
        Self::checked_file(self.open_entry(path, OFlags::PATH)?)
    }

    fn checked_file(fd: OwnedFd) -> Result<std::fs::File, Error> {
        let metadata = fs::fstat(&fd).map_err(denied)?;
        if fs::FileType::from_raw_mode(metadata.st_mode) != fs::FileType::RegularFile {
            return Err(Error::new(
                "not_regular_file",
                "Expected a regular workspace file.",
            ));
        }
        if metadata.st_nlink != 1 {
            return Err(Error::new(
                "unsafe_path",
                "Discovery does not open hard-linked files.",
            ));
        }
        harmony_generic::linux::descriptor::reopen_readable(&fd, false)
            .map(std::fs::File::from)
            .map_err(|_| {
                Error::new(
                    "discovery_failed",
                    "The checked workspace file could not be read.",
                )
            })
    }
}

fn same_ignore_revision(left: &fs::Stat, right: &fs::Stat) -> bool {
    left.st_dev == right.st_dev
        && left.st_ino == right.st_ino
        && left.st_mode == right.st_mode
        && left.st_nlink == right.st_nlink
        && left.st_size == right.st_size
        && left.st_mtime == right.st_mtime
        && left.st_mtime_nsec == right.st_mtime_nsec
        && left.st_ctime == right.st_ctime
        && left.st_ctime_nsec == right.st_ctime_nsec
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignore_revisions_distinguish_edits_and_replacement() {
        let directory =
            std::env::temp_dir().join(format!("harmony-ignore-revision-{}", std::process::id()));
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        std::fs::create_dir(&directory).unwrap();
        let cleanup = Cleanup(directory);
        let path = cleanup.0.join(".gitignore");
        let replacement = cleanup.0.join(".editor-save");
        std::fs::write(&path, "private.txt\n").unwrap();
        let original = std::fs::File::open(&path).unwrap();
        let before = fs::fstat(&original).unwrap();
        assert!(same_ignore_revision(
            &before,
            &fs::fstat(&original).unwrap()
        ));
        std::fs::write(&path, "private.txt\nnotes.txt\n").unwrap();
        let edited = fs::fstat(&original).unwrap();
        assert!(!same_ignore_revision(&before, &edited));
        std::fs::write(&replacement, "private.txt\nnotes.txt\n").unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        let at_path = fs::fstat(std::fs::File::open(&path).unwrap()).unwrap();
        assert!(!same_ignore_revision(&edited, &at_path));
    }

    #[test]
    fn unknown_entry_type_uses_confined_metadata() {
        let workspace = Workspace::open().unwrap_or_else(|error| panic!("{}", error.code));
        for (path, expected) in [
            ("Cargo.toml", fs::FileType::RegularFile),
            ("src", fs::FileType::Directory),
        ] {
            assert!(workspace.visible_child(path));
            assert_eq!(
                workspace.entry_type(path, fs::FileType::Unknown).ok(),
                Some(expected)
            );
        }
    }
}
