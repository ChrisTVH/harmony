//! Translate the operator's trust decision and the public operation.

use std::path::{Component, Path, PathBuf};

use harmony_core::{Capability, Error};
use serde::Deserialize;
use serde_json::Value;

use crate::apply::{Applied, Preview};

pub const CAPABILITY: Capability = Capability {
    operation: "apply_patch",
    summary: "Apply a text patch to an explicitly trusted Linux workspace.",
    permissions: &["write"],
};

pub const PREVIEW: Capability = Capability {
    operation: "patch.preview",
    summary: "Preview an exact patch plan and diff without changing files.",
    permissions: &["read"],
};

/// The caller must source both values from operator configuration, not JSONL.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct TrustedWorkspace {
    root: PathBuf,
    formatter: Option<PathBuf>,
    dedicated_tmpfs: bool,
}

impl TrustedWorkspace {
    pub fn from_opt_in(trusted: bool, root: Option<PathBuf>) -> Option<Self> {
        let root = root?;
        let valid_root = root.is_absolute()
            && root.to_str().is_some()
            && root
                .components()
                .any(|part| matches!(part, Component::Normal(_)))
            && !root
                .components()
                .any(|part| matches!(part, Component::ParentDir));
        (cfg!(target_os = "linux") && trusted && valid_root).then_some(Self {
            root,
            formatter: None,
            dedicated_tmpfs: false,
        })
    }

    /// Strict mode is explicit; neither missing support nor an unsafe mount may
    /// fall back to the existing trusted workspace mode.
    pub fn from_launch_mode(mode: Option<&str>, root: Option<PathBuf>) -> Option<Self> {
        let mut workspace = Self::from_opt_in(matches!(mode, Some("1" | "tmpfs")), root)?;
        workspace.dedicated_tmpfs = mode == Some("tmpfs");
        Some(workspace)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Optional absolute rustfmt executable, from operator configuration only.
    pub fn with_formatter(mut self, formatter: Option<PathBuf>) -> Self {
        self.formatter = formatter;
        self
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    patch_text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyParams {
    patch_text: String,
    approval: Option<String>,
}

fn trusted(workspace: Option<&TrustedWorkspace>) -> Result<&TrustedWorkspace, Error> {
    workspace.ok_or_else(|| {
        Error::new(
            "permission_denied",
            "Patch review and application require explicit operator opt-in for a trusted Linux workspace.",
        )
    })
}

pub fn preview(
    workspace: Option<&TrustedWorkspace>,
    params: Option<Value>,
) -> Result<Preview, Error> {
    let workspace = trusted(workspace)?;
    let params: Params = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_patch", "Expected a single patchText string."))?;
    #[cfg(target_os = "linux")]
    {
        let crate::apply::plan::Outcome::Preview(review) =
            run(workspace, &params.patch_text, None)?
        else {
            unreachable!("review cannot write");
        };
        Ok(review)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (workspace, params.patch_text);
        Err(unsupported())
    }
}

pub fn apply(
    workspace: Option<&TrustedWorkspace>,
    params: Option<Value>,
) -> Result<Applied, Error> {
    let workspace = trusted(workspace)?;
    let params: ApplyParams =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| {
            Error::new(
                "invalid_patch",
                "Expected patchText and its approved plan ID.",
            )
        })?;
    let approval = params
        .approval
        .as_deref()
        .filter(|id| id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or_else(|| {
            Error::new(
                "approval_required",
                "Preview and approve the exact patch before applying.",
            )
        })?;
    #[cfg(target_os = "linux")]
    {
        let crate::apply::plan::Outcome::Applied(result) =
            run(workspace, &params.patch_text, Some(approval))?
        else {
            unreachable!("approved application returns an outcome");
        };
        Ok(result)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (workspace, params.patch_text, approval);
        Err(unsupported())
    }
}

#[cfg(target_os = "linux")]
fn run(
    workspace: &TrustedWorkspace,
    patch_text: &str,
    approval: Option<&str>,
) -> Result<crate::apply::plan::Outcome, Error> {
    if workspace.dedicated_tmpfs && workspace.formatter.is_some() {
        return Err(Error::new(
            "formatter_failed",
            "Confined patching does not run external formatters.",
        ));
    }
    if workspace
        .formatter
        .as_ref()
        .is_some_and(|path| !path.is_absolute())
    {
        return Err(Error::new(
            "formatter_failed",
            "The configured rustfmt path must be absolute.",
        ));
    }
    crate::apply::plan::review_or_apply(
        &workspace.root,
        patch_text,
        workspace.formatter.as_deref(),
        approval,
        workspace.dedicated_tmpfs,
    )
}

#[cfg(not(target_os = "linux"))]
fn unsupported() -> Error {
    Error::new(
        "permission_denied",
        "Patch review and application require Linux.",
    )
}

/// Private operator entrypoint, never registered as a Patch capability.
#[cfg(target_os = "linux")]
pub fn operator_snapshots(
    workspace: &TrustedWorkspace,
    home: &Path,
    operation: &str,
    params: Option<Value>,
) -> Result<Value, Error> {
    if workspace
        .formatter
        .as_ref()
        .is_some_and(|path| !path.is_absolute())
        || (workspace.dedicated_tmpfs && workspace.formatter.is_some())
    {
        return Err(Error::new(
            "formatter_failed",
            "The configured formatter cannot run in this workspace.",
        ));
    }
    crate::apply::plan::snapshots::dispatch(
        &workspace.root,
        home,
        workspace.formatter.as_deref(),
        workspace.dedicated_tmpfs,
        operation,
        params,
    )
}
