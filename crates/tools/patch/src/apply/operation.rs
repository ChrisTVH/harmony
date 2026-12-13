//! Translate the operator's trust decision and the public operation.

use std::path::{Component, PathBuf};

use harmony_core::{Capability, Error};
use serde::Deserialize;
use serde_json::Value;

use crate::apply::Applied;

pub const CAPABILITY: Capability = Capability {
    operation: "apply_patch",
    summary: "Apply a text patch to an explicitly trusted Linux workspace.",
    permissions: &["write"],
};

/// The caller must source both values from operator configuration, not JSONL.
pub struct TrustedWorkspace(#[cfg_attr(not(target_os = "linux"), allow(dead_code))] PathBuf);

impl TrustedWorkspace {
    pub fn from_opt_in(trusted: bool, root: Option<PathBuf>) -> Option<Self> {
        let root = root?;
        let valid_root = root.is_absolute()
            && root
                .components()
                .any(|part| matches!(part, Component::Normal(_)))
            && !root
                .components()
                .any(|part| matches!(part, Component::ParentDir));
        (cfg!(target_os = "linux") && trusted && valid_root).then_some(Self(root))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    patch_text: String,
}

pub fn apply(
    workspace: Option<&TrustedWorkspace>,
    params: Option<Value>,
) -> Result<Applied, Error> {
    let workspace = workspace.ok_or_else(|| {
        Error::new(
            "permission_denied",
            "Apply patch is disabled. A trusted Linux workspace and explicit operator opt-in are required.",
        )
    })?;
    let params: Params = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_patch", "Expected a single patchText string."))?;
    apply_text(workspace, &params.patch_text)
}

#[cfg(target_os = "linux")]
fn apply_text(workspace: &TrustedWorkspace, patch_text: &str) -> Result<Applied, Error> {
    crate::apply::plan::run(&workspace.0, patch_text)
}

#[cfg(not(target_os = "linux"))]
fn apply_text(_: &TrustedWorkspace, _: &str) -> Result<Applied, Error> {
    Err(Error::new(
        "permission_denied",
        "Patch application requires Linux.",
    ))
}
