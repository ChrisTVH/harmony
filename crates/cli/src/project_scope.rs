//! Launch-time project scope used by tools and local operator goals.

#[cfg(target_os = "linux")]
mod memory;
#[cfg(target_os = "linux")]
pub use memory::memory_project_identity;

use harmony_core::Error;
use serde_json::{Value, json};

pub(crate) fn project_read_allowed(operation: &str, patch_root: Option<&std::path::Path>) -> bool {
    if std::env::var_os(harmony_discovery::SCOPE_ENV).is_some() {
        // The discovery backend opens the attested workspace from the neutral cwd.
        return harmony_discovery::scoped_operation(operation);
    }
    let patch = matches!(operation, "patch.preview" | "apply_patch");
    let read = operation.starts_with("read.")
        || matches!(
            operation,
            "fs.list"
                | "fs.list_prepare"
                | "fs.list_approve"
                | "fs.list_check_delivery"
                | "fs.find"
                | "fs.find_check_delivery"
                | "fs.grep"
                | "fs.grep_capture"
                | "fs.grep_check_delivery"
        );
    if !(patch || read)
        || (operation != harmony_read::DELEGATED.operation
            && operation != harmony_read::DELEGATED_IMAGE.operation
            && operation != harmony_discovery::FIND_CHECK_DELIVERY.operation
            && operation != harmony_discovery::LIST_CHECK_DELIVERY.operation
            && operation != harmony_discovery::GREP_CAPTURE.operation
            && operation != harmony_discovery::GREP_CHECK_DELIVERY.operation
            && std::env::var("HARMONY_REQUIRE_READ_ROOT").as_deref() != Ok("1"))
    {
        return true;
    }
    // Leave authorization errors to the patch backend when it is not opted in.
    if patch && patch_root.is_none() {
        return true;
    }
    let Some((root, _)) = project_read_scope() else {
        return false;
    };
    !patch
        || patch_root
            .and_then(|path| path.canonicalize().ok())
            .is_some_and(|path| path.starts_with(&root) && public_project_path(&path))
}

fn public_project_path(path: &std::path::Path) -> bool {
    !harmony_core::workspace::sensitive_path(path)
        && !path
            .components()
            .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
}

pub(crate) fn project_read_scope() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let root = std::path::PathBuf::from(std::env::var_os("HARMONY_READ_ROOT")?);
    if !root.is_absolute() {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let cwd = std::env::current_dir().ok()?;
    let home = std::path::PathBuf::from(std::env::var_os("HOME")?)
        .canonicalize()
        .ok()?;
    (root.parent().is_some()
        && !home.starts_with(&root)
        && cwd.starts_with(&root)
        && public_project_path(&cwd))
    .then_some((root, cwd))
}

pub(crate) fn delegation_scope(params: Option<Value>) -> Result<Value, Error> {
    if params.is_some() {
        return Err(Error::new(
            "invalid_request",
            "The delegation scope is selected by the launcher.",
        ));
    }
    if !harmony_core::permissions::LocalPolicy::load()?.is_named() {
        return Err(Error::new(
            "permission_denied",
            "Delegation requires a named launcher policy.",
        ));
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        fn identity(path: &std::path::Path) -> Option<[String; 2]> {
            let metadata = path.metadata().ok()?;
            metadata
                .is_dir()
                .then(|| [metadata.dev().to_string(), metadata.ino().to_string()])
        }

        let denied = || {
            Error::new(
                "workspace_required",
                "Could not verify the designated delegation project.",
            )
        };
        let (root, cwd) = project_read_scope().ok_or_else(denied)?;
        let root_identity = identity(&root).ok_or_else(denied)?;
        let cwd_identity = identity(std::path::Path::new(".")).ok_or_else(denied)?;
        if identity(&cwd).as_ref() != Some(&cwd_identity) {
            return Err(denied());
        }
        Ok(json!({
            "root": root.to_str().ok_or_else(denied)?,
            "cwd": cwd.to_str().ok_or_else(denied)?,
            "root_identity": root_identity,
            "cwd_identity": cwd_identity,
        }))
    }
    #[cfg(not(target_os = "linux"))]
    Err(Error::new(
        "workspace_required",
        "Delegation scope verification requires Linux.",
    ))
}
