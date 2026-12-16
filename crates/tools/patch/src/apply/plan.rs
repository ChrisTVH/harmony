//! Build a bounded plan from read-only workspace snapshots.

mod execute;
mod review;

use std::collections::BTreeMap;
use std::path::Path;
use std::rc::Rc;

use harmony_core::Error;
use serde_json::{Value, json};

use crate::apply::filesystem::{
    FsError, Ownership, ParentIdentity, Root, Snapshot, WorkspaceReader, validate_path,
};
use crate::apply::text::{self, TextErrorKind};
use crate::grammar::{self as parser, Action, Operation};

const MAX_OPERATIONS: usize = 24;
const MAX_DIRECTORIES: usize = 64;
const MAX_PATH_BYTES: usize = 512;
const MAX_FILE_BYTES: usize = 1024 * 1024;
const MAX_PLAN_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONTEXT_SCAN_BYTES: usize = 32 * 1024 * 1024;
const NEW_FILE_MODE: u32 = 0o600;

#[derive(Clone)]
enum Image {
    Original,
    Missing,
    Written(Rc<Content>),
}

struct Content {
    bytes: Vec<u8>,
    mode: u32,
    owner: Option<Ownership>,
    label: Option<Vec<u8>>,
}

type Current<'a> = (&'a [u8], u32, Option<Ownership>, Option<&'a [u8]>);

struct Entry {
    original: Option<Snapshot>,
    current: Image,
}

impl Entry {
    fn current(&self) -> Option<Current<'_>> {
        match &self.current {
            Image::Original => self
                .original
                .as_ref()
                .and_then(|snapshot| snapshot.file.as_ref())
                .map(|file| {
                    (
                        file.bytes.as_slice(),
                        file.mode,
                        Some(file.owner()),
                        file.label.as_deref(),
                    )
                }),
            Image::Missing => None,
            Image::Written(content) => Some((
                &content.bytes,
                content.mode,
                content.owner,
                content.label.as_deref(),
            )),
        }
    }

    fn matches(&self, image: &Image, actual: &Snapshot, parent: &ParentIdentity) -> bool {
        if parent != &actual.parent {
            return false;
        }
        match image {
            Image::Original => self
                .original
                .as_ref()
                .map_or_else(|| actual.file.is_none(), |original| original == actual),
            Image::Missing => actual.file.is_none(),
            Image::Written(content) => actual.file.as_ref().is_some_and(|file| {
                file.bytes == content.bytes
                    && file.mode == content.mode
                    && content
                        .owner
                        .is_none_or(|owner| owner == file.owner() && content.label == file.label)
            }),
        }
    }
}

enum Planned {
    Write {
        path: String,
        before: Image,
        after: Rc<Content>,
        new: bool,
    },
    Delete {
        path: String,
        before: Image,
    },
    Move {
        from: String,
        path: String,
        source: Image,
        destination: Image,
        after: Rc<Content>,
    },
}

struct Plan {
    entries: BTreeMap<String, Entry>,
    directories: BTreeMap<String, Option<ParentIdentity>>,
    operations: Vec<Planned>,
    bytes: usize,
    scan_remaining: usize,
    suggest_location: bool,
}

fn parent_leaf(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or((".", path))
}

fn parse_patch(patch_text: &str) -> Result<Vec<Operation>, Error> {
    let operations = parser::parse(patch_text).map_err(|failure| {
        error_at(
            Error::new("invalid_patch", failure.message),
            None,
            Some(failure.line),
        )
    })?;
    if operations.len() > MAX_OPERATIONS {
        return Err(limit());
    }
    Ok(operations)
}

pub(crate) fn review_or_apply(
    workspace: &Path,
    patch_text: &str,
    formatter: Option<&Path>,
    approval: Option<&str>,
    dedicated_tmpfs: bool,
) -> Result<Outcome, Error> {
    let operations = parse_patch(patch_text)?;
    let policy = harmony_core::permissions::LocalPolicy::load_workspace(Some(workspace))?;
    let mut review_required = false;
    for operation in &operations {
        let mut paths = vec![operation.path.as_str()];
        if let Action::Update { to: Some(to), .. } = &operation.action {
            paths.push(to);
        }
        let mut resources = BTreeMap::new();
        for path in paths {
            validate_path(path).map_err(fs_error)?;
            policy.workspace_path("read", path)?;
            review_required |= policy.workspace_protected_review("patch.apply", path);
            for (offset, _) in path.match_indices('/') {
                resources.insert(&path[..offset], ());
            }
            resources.insert(path, ());
        }
        policy.reviewed_paths(
            "patch.apply",
            &resources.keys().copied().collect::<Vec<_>>(),
        )?;
    }
    let root = Root::open(workspace, dedicated_tmpfs).map_err(fs_error)?;
    let mut plan = Plan::build(&root.reader(), operations, approval.is_none())?;
    if let Some(formatter) = formatter {
        plan.format_final_files(formatter)?;
    }
    let review = plan.review(&root, workspace, patch_text, review_required)?;
    let Some(approval) = approval else {
        // The plan may have taken time to construct. Do not attest a
        // boundary that no longer matches the opened mount.
        root.verify_boundary(workspace).map_err(fs_error)?;
        return Ok(Outcome::Preview(review));
    };
    if approval != review.approval {
        return Err(Error::new(
            "stale_plan",
            "The approved plan no longer matches. Preview it again before writing.",
        ));
    }
    root.verify_boundary(workspace).map_err(fs_error)?;
    let mut result = plan.commit(&root, |_| Ok(()))?;
    result.diffs = review.diffs;
    result.confinement = review.confinement;
    Ok(Outcome::Applied(result))
}

pub(crate) enum Outcome {
    Preview(crate::apply::Preview),
    Applied(crate::apply::Applied),
}

#[cfg(test)]
fn prepare(reader: &WorkspaceReader<'_>, patch_text: &str) -> Result<Plan, Error> {
    Plan::build(reader, parse_patch(patch_text)?, true)
}

impl Plan {
    fn build(
        reader: &WorkspaceReader<'_>,
        operations: Vec<Operation>,
        suggest_location: bool,
    ) -> Result<Self, Error> {
        let mut plan = Self {
            entries: BTreeMap::new(),
            directories: BTreeMap::new(),
            operations: Vec::new(),
            bytes: 0,
            scan_remaining: MAX_CONTEXT_SCAN_BYTES,
            suggest_location,
        };
        for Operation { line, path, action } in operations {
            let op = plan
                .operation(reader, &path, action)
                .map_err(|error| error_at(error, Some(&path), Some(line)))?;
            plan.operations.push(op);
        }
        Ok(plan)
    }

    fn operation(
        &mut self,
        reader: &WorkspaceReader<'_>,
        path: &str,
        action: Action,
    ) -> Result<Planned, Error> {
        self.load(reader, path, matches!(&action, Action::Add(_)))?;
        let entry = &self.entries[path];
        let before = entry.current.clone();
        let operation = match action {
            Action::Add(lines) => {
                if entry.current().is_some() {
                    return Err(conflict());
                }
                let mut text = lines.join("\n");
                if !lines.is_empty() {
                    text.push('\n');
                }
                let bytes = edit(text.as_bytes(), &[], &mut self.scan_remaining, false)?;
                let after = self.content(bytes, NEW_FILE_MODE, None, None)?;
                self.set(path, Image::Written(after.clone()));
                Planned::Write {
                    path: path.into(),
                    before,
                    after,
                    new: true,
                }
            }
            Action::Delete => {
                let (bytes, _, _, _) = entry.current().ok_or_else(conflict)?;
                edit(bytes, &[], &mut self.scan_remaining, false)?; // A delete must still target a regular UTF-8 text file.
                self.set(path, Image::Missing);
                Planned::Delete {
                    path: path.into(),
                    before,
                }
            }
            Action::Update { to, hunks } => {
                let (bytes, mode, owner, label) = entry.current().ok_or_else(conflict)?;
                let edited = edit(
                    bytes,
                    &hunks,
                    &mut self.scan_remaining,
                    self.suggest_location && matches!(before, Image::Original),
                )?;
                let after = self.content(edited, mode, owner, label.map(<[u8]>::to_vec))?;
                if let Some(to) = to {
                    if path == to {
                        return Err(conflict());
                    }
                    self.load(reader, &to, true)
                        .map_err(|error| error_at(error, Some(&to), None))?;
                    let dest = &self.entries[&to];
                    if dest.current().is_some() {
                        return Err(error_at(conflict(), Some(&to), None));
                    }
                    let destination = dest.current.clone();
                    self.set(path, Image::Missing);
                    self.set(&to, Image::Written(after.clone()));
                    Planned::Move {
                        from: path.into(),
                        path: to,
                        source: before,
                        destination,
                        after,
                    }
                } else {
                    self.set(path, Image::Written(after.clone()));
                    Planned::Write {
                        path: path.into(),
                        before,
                        after,
                        new: false,
                    }
                }
            }
        };
        Ok(operation)
    }

    fn parent_plan(&mut self, reader: &WorkspaceReader<'_>, path: &str) -> Result<bool, Error> {
        let mut missing = false;
        // Verify every ancestor for destinations, not just the last existing
        // one: a name in a case-folded ancestor is not a bytewise plan key.
        for parent in std::iter::once(".").chain(path.match_indices('/').map(|(i, _)| &path[..i])) {
            if self.entries.contains_key(parent) {
                return Err(conflict());
            }
            if !self.directories.contains_key(parent) {
                let identity = if missing {
                    None
                } else {
                    reader.directory(parent).map_err(fs_error)?
                };
                self.directories.insert(parent.into(), identity);
                if self
                    .directories
                    .values()
                    .filter(|identity| identity.is_none())
                    .count()
                    > MAX_DIRECTORIES
                {
                    return Err(limit());
                }
            }
            missing = self.directories[parent].is_none();
        }
        Ok(missing)
    }

    fn load(
        &mut self,
        reader: &WorkspaceReader<'_>,
        path: &str,
        create_parents: bool,
    ) -> Result<(), Error> {
        if self.entries.contains_key(path) {
            return Ok(());
        }
        if path.len() > MAX_PATH_BYTES {
            return Err(limit());
        }
        validate_path(path).map_err(fs_error)?;
        if self.directories.contains_key(path) {
            return Err(conflict());
        }
        let original = if create_parents && self.parent_plan(reader, path)? {
            None
        } else {
            Some(reader.read(path, MAX_FILE_BYTES).map_err(fs_error)?)
        };
        // Different spellings of an ancestor can still lead to one parent.
        // For a verified bytewise directory, its identity and leaf are the key.
        if let Some(original) = &original {
            let (_, leaf) = parent_leaf(path);
            if self.entries.iter().any(|(other, entry)| {
                entry
                    .original
                    .as_ref()
                    .is_some_and(|before| before.parent == original.parent)
                    && parent_leaf(other).1 == leaf
            }) {
                return Err(conflict());
            }
            self.charge(original.file.as_ref().map_or(0, |file| file.bytes.len()))?;
        }
        self.entries.insert(
            path.into(),
            Entry {
                original,
                current: Image::Original,
            },
        );
        Ok(())
    }

    fn set(&mut self, path: &str, image: Image) {
        self.entries
            .get_mut(path)
            .expect("paths are loaded before planning")
            .current = image;
    }

    fn content(
        &mut self,
        bytes: Vec<u8>,
        mode: u32,
        owner: Option<Ownership>,
        label: Option<Vec<u8>>,
    ) -> Result<Rc<Content>, Error> {
        if bytes.len() > MAX_FILE_BYTES {
            return Err(limit());
        }
        self.charge(bytes.len())?;
        Ok(Rc::new(Content {
            bytes,
            mode,
            owner,
            label,
        }))
    }

    fn charge(&mut self, bytes: usize) -> Result<(), Error> {
        self.bytes = self
            .bytes
            .checked_add(bytes)
            .filter(|total| *total <= MAX_PLAN_BYTES)
            .ok_or_else(limit)?;
        Ok(())
    }
}

fn edit(
    bytes: &[u8],
    hunks: &[parser::Hunk],
    scan_remaining: &mut usize,
    suggest_location: bool,
) -> Result<Vec<u8>, Error> {
    text::apply_with_budget(bytes, hunks, scan_remaining, suggest_location).map_err(|failure| {
        let mut error = match failure.kind {
            TextErrorKind::InvalidText => Error::new(
                "invalid_patch",
                "Patch requires UTF-8 text with consistent, representable line endings.",
            ),
            TextErrorKind::Mismatch => {
                Error::new("context_mismatch", "Patch context did not match the file.")
            }
            TextErrorKind::Limit => limit(),
            TextErrorKind::Ambiguous => Error::new(
                "ambiguous_context",
                "Patch context matches more than once; supply more context.",
            ),
        };
        if let Some(line) = failure.candidate_line {
            error.data = Some(json!({ "candidate_line": line }));
        }
        error_at(error, None, failure.line)
    })
}

fn limit() -> Error {
    Error::new("limit_exceeded", "Patch exceeds the workspace plan limits.")
}
fn conflict() -> Error {
    Error::new(
        "conflict",
        "Path conflicts with the planned state of the workspace.",
    )
}

fn fs_error(error: FsError) -> Error {
    match error {
        FsError::Outside => Error::new(
            "path_outside_workspace",
            "Path is not an allowed workspace path.",
        ),
        FsError::Boundary => Error::new(
            "patch_boundary_unavailable",
            "Confined patching requires a private, dedicated tmpfs mounted at the workspace root. No trusted-mode fallback.",
        ),
        FsError::Conflict => conflict(),
        FsError::Limit => limit(),
        FsError::Denied => Error::new(
            "permission_denied",
            "Workspace permissions do not allow the patch.",
        ),
        FsError::Unsupported => Error::new(
            "permission_denied",
            "Safe patch application is not supported by this filesystem or kernel.",
        ),
        FsError::Io => Error::new("io_error", "Patch filesystem operation failed."),
    }
}

fn error_at(mut error: Error, path: Option<&str>, line: Option<usize>) -> Error {
    let mut data = error
        .data
        .take()
        .and_then(|data| data.as_object().cloned())
        .unwrap_or_default();
    if let Some(path) = path.filter(|path| path.len() <= MAX_PATH_BYTES) {
        data.entry("path").or_insert_with(|| json!(path));
    }
    if let Some(line) = line {
        data.entry("line").or_insert_with(|| json!(line));
    }
    if !data.is_empty() {
        error.data = Some(Value::Object(data));
    }
    error
}

#[cfg(test)]
mod tests;
