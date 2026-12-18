//! Exact, attributable workspace changes for the private operator undo command.
mod storage;
mod undo;

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use harmony_core::Error;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use super::{Image, MAX_FILE_BYTES, Outcome, Plan, fs_error, workspace_patch};
use crate::apply::filesystem::{Ownership, ParentIdentity, Root, Snapshot};
use storage::Store;

const VERSION: usize = 1;
const MAX_RECORDS: usize = 256;
const MAX_CHANGES: usize = 48;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: usize,
    session_id: String,
    workspace: String,
    cwd: String,
    root: ParentIdentity,
    boundary: Value,
    records: Vec<Record>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    turn: String,
    state: State,
    changes: BTreeMap<String, Transition>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Preparing,
    Applied,
    Undoing,
    Undone,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ImageData {
    contents: String,
    mode: u32,
    owner: Ownership,
    label: Option<Vec<u8>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transition {
    before_parent: Option<ParentIdentity>,
    before: Option<ImageData>,
    after_parent: Option<ParentIdentity>,
    after: Option<ImageData>,
}

impl ImageData {
    fn from_snapshot(snapshot: &Snapshot) -> Result<Option<Self>, Error> {
        snapshot
            .file
            .as_ref()
            .map(|file| {
                Ok(Self {
                    contents: std::str::from_utf8(&file.bytes)
                        .map_err(|_| unavailable())?
                        .into(),
                    mode: file.mode,
                    owner: file.owner(),
                    label: file.label.clone(),
                })
            })
            .transpose()
    }
    fn valid(&self) -> bool {
        self.contents.len() <= MAX_FILE_BYTES
            && self.mode <= 0o777
            && self.label.as_ref().is_none_or(|label| label.len() <= 1024)
    }
}

fn valid_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_approval(approval: &str) -> bool {
    approval.len() == 64 && approval.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn unavailable() -> Error {
    Error::new(
        "snapshot_unavailable",
        "The private Patch journal could not be verified.",
    )
}

fn limit() -> Error {
    Error::new(
        "snapshot_limit",
        "Patch snapshots exceed the private session budget.",
    )
}

fn stale() -> Error {
    Error::new(
        "snapshot_conflict",
        "A Patch file, directory, or scope changed. Nothing was reverted.",
    )
}

fn unresolved() -> Error {
    Error::new(
        "snapshot_unresolved",
        "This Patch turn is incomplete or already reverted. Check the workspace before proceeding.",
    )
}

fn missing_receipt() -> Error {
    Error::new(
        "snapshot_unverified",
        "Patch verification could not finish after the write. Check the workspace; do not retry automatically.",
    )
}

fn invalid() -> Error {
    Error::new(
        "invalid_request",
        "Expected a bounded private Patch snapshot request.",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Scope {
    session_id: String,
    turn_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CaptureRequest {
    session_id: String,
    turn_id: String,
    patch_text: String,
    approval: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UndoRequest {
    session_id: String,
    turn_id: String,
    approval: String,
}

fn params<T: DeserializeOwned>(value: Option<Value>) -> Result<T, Error> {
    serde_json::from_value(value.unwrap_or(Value::Null)).map_err(|_| invalid())
}

pub(crate) fn dispatch(
    workspace: &Path,
    home: &Path,
    formatter: Option<&Path>,
    dedicated: bool,
    operation: &str,
    value: Option<Value>,
) -> Result<Value, Error> {
    match operation {
        "patch.snapshot.apply" => {
            let request: CaptureRequest = params(value)?;
            if !valid_token(&request.session_id)
                || !valid_token(&request.turn_id)
                || !valid_approval(&request.approval)
            {
                return Err(invalid());
            }
            let mut capture = Capture {
                home,
                session: &request.session_id,
                turn: &request.turn_id,
            };
            let Outcome::Applied(applied) = workspace_patch(
                workspace,
                &request.patch_text,
                formatter,
                Some(&request.approval),
                dedicated,
                Some(&mut capture),
            )?
            else {
                unreachable!("approved Patch returns an outcome")
            };
            Ok(json!(applied))
        }
        "patch.snapshot.preview" => undo::run(workspace, home, dedicated, params(value)?, None),
        "patch.snapshot.undo" => {
            let request: UndoRequest = params(value)?;
            if !valid_approval(&request.approval) {
                return Err(invalid());
            }
            undo::run(
                workspace,
                home,
                dedicated,
                Scope {
                    session_id: request.session_id,
                    turn_id: request.turn_id,
                },
                Some(&request.approval),
            )
        }
        _ => Err(invalid()),
    }
}

fn cwd() -> Result<String, Error> {
    std::env::current_dir()
        .map_err(|_| unavailable())?
        .into_os_string()
        .into_string()
        .map_err(|_| unavailable())
}

fn scope(journal: &Journal, root: &Root, workspace: &Path, session: &str) -> Result<(), Error> {
    if journal.version != VERSION
        || journal.session_id != session
        || workspace.as_os_str() != journal.workspace.as_str()
        || journal.cwd != cwd()?
        || root.fingerprint_identity().map_err(fs_error)? != journal.root
        || serde_json::to_value(root.boundary_fingerprint()).map_err(|_| unavailable())?
            != journal.boundary
        || journal.records.len() > MAX_RECORDS
    {
        return Err(stale());
    }
    root.verify_boundary(workspace).map_err(fs_error)?;
    root.verify_same_root(workspace).map_err(fs_error)
}

pub(super) struct Capture<'a> {
    home: &'a Path,
    session: &'a str,
    turn: &'a str,
}

impl Capture<'_> {
    pub(super) fn prepare(
        &mut self,
        root: &Root,
        workspace: &Path,
        plan: &Plan,
    ) -> Result<Prepared, Error> {
        root.verify_same_root(workspace).map_err(fs_error)?;
        let store = Store::open(self.home, self.session, true)?.ok_or_else(unavailable)?;
        let mut journal = match store.read()? {
            Some(value) => value,
            None => Journal {
                version: VERSION,
                session_id: self.session.into(),
                cwd: cwd()?,
                workspace: workspace.to_str().ok_or_else(unavailable)?.into(),
                root: root.fingerprint_identity().map_err(fs_error)?,
                boundary: serde_json::to_value(root.boundary_fingerprint())
                    .map_err(|_| unavailable())?,
                records: Vec::new(),
            },
        };
        scope(&journal, root, workspace, self.session)?;
        if journal.records.len() >= MAX_RECORDS || plan.entries.len() > MAX_CHANGES {
            return Err(limit());
        }
        if journal.records.iter().any(|record| {
            matches!(record.state, State::Preparing | State::Undoing)
                || (record.turn == self.turn && record.state != State::Applied)
        }) {
            return Err(unresolved());
        }

        // Undo coalesces every Patch in this turn into one bounded file set.
        let turn_paths: BTreeSet<_> = journal
            .records
            .iter()
            .filter(|record| record.turn == self.turn)
            .flat_map(|record| record.changes.keys())
            .chain(plan.entries.keys())
            .collect();
        if turn_paths.len() > MAX_CHANGES {
            return Err(limit());
        }

        let mut expected = BTreeMap::new();
        let mut changes = BTreeMap::new();
        for (path, entry) in &plan.entries {
            let before = entry
                .original
                .as_ref()
                .map(ImageData::from_snapshot)
                .transpose()?
                .flatten();
            let after = match &entry.current {
                Image::Original => Expected::Exact(before.clone()),
                Image::Missing => Expected::Exact(None),
                Image::Written(content) => Expected::Written {
                    contents: std::str::from_utf8(&content.bytes)
                        .map_err(|_| unavailable())?
                        .into(),
                    mode: content.mode,
                    owner: content.owner,
                    label: content.label.clone(),
                },
            };
            // Reserve the planned postimage size before writing. Final
            // ownership and parent identity come from the verified result.
            let reserve = after.reserve(&before);
            expected.insert(path.clone(), after);
            changes.insert(
                path.clone(),
                Transition {
                    before_parent: entry.original.as_ref().map(|image| image.parent.clone()),
                    before,
                    after_parent: None,
                    after: reserve,
                },
            );
        }
        journal.records.push(Record {
            turn: self.turn.into(),
            state: State::Preparing,
            changes,
        });
        // Parent metadata and a created file's SELinux label aren't known
        // until publication. Keep more than their maximum encoded size free.
        store.write_with_headroom(&journal, 256 * 1024)?;
        Ok(Prepared {
            journal,
            store,
            expected,
        })
    }
}

enum Expected {
    Exact(Option<ImageData>),
    Written {
        contents: String,
        mode: u32,
        owner: Option<Ownership>,
        label: Option<Vec<u8>>,
    },
}

impl Expected {
    fn reserve(&self, before: &Option<ImageData>) -> Option<ImageData> {
        match self {
            Self::Exact(image) => image.clone(),
            Self::Written {
                contents,
                mode,
                owner,
                label,
            } => Some(ImageData {
                contents: contents.clone(),
                mode: *mode,
                owner: owner
                    .or_else(|| before.as_ref().map(|image| image.owner))
                    .unwrap_or_else(Ownership::placeholder),
                label: label.clone(),
            }),
        }
    }
    fn matches(&self, actual: &Option<ImageData>) -> bool {
        match self {
            Self::Exact(expected) => actual == expected,
            Self::Written {
                contents,
                mode,
                owner,
                label,
            } => actual.as_ref().is_some_and(|file| {
                &file.contents == contents
                    && file.mode == *mode
                    && owner.is_none_or(|owner| owner == file.owner && file.label == *label)
            }),
        }
    }
}

pub(super) struct Prepared {
    journal: Journal,
    store: Store,
    expected: BTreeMap<String, Expected>,
}

impl Prepared {
    pub(super) fn commit(
        mut self,
        plan: &Plan,
        root: &Root,
        workspace: &Path,
    ) -> Result<crate::apply::Applied, Error> {
        let mut mutation_attempted = false;
        let result = plan.commit(root, |_| {
            root.verify_boundary(workspace)?;
            root.verify_same_root(workspace)?;
            mutation_attempted = true;
            Ok(())
        });
        match result {
            Ok(applied) => {
                self.finish(root, workspace)?;
                Ok(applied)
            }
            Err(error) if !mutation_attempted => {
                // The exclusive store lock covers prepare, preflight and cleanup.
                self.journal.records.pop();
                self.store.write(&self.journal).map_err(|_| unresolved())?;
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    fn finish(mut self, root: &Root, workspace: &Path) -> Result<(), Error> {
        scope(&self.journal, root, workspace, &self.journal.session_id)
            .map_err(|_| missing_receipt())?;
        let record = self
            .journal
            .records
            .last_mut()
            .ok_or_else(missing_receipt)?;
        for (path, expected) in self.expected {
            let actual = root
                .read(&path, MAX_FILE_BYTES)
                .map_err(|_| missing_receipt())?;
            let value = ImageData::from_snapshot(&actual).map_err(|_| missing_receipt())?;
            let change = record.changes.get_mut(&path).ok_or_else(missing_receipt)?;
            if !expected.matches(&value)
                || change
                    .before_parent
                    .as_ref()
                    .is_some_and(|parent| parent != &actual.parent)
            {
                return Err(missing_receipt());
            }
            change.after_parent = Some(actual.parent);
            change.after = value;
        }
        record.state = State::Applied;
        self.store
            .write(&self.journal)
            .map_err(|_| missing_receipt())
    }
}

#[test]
fn preflight_conflict_does_not_poison_subsequent_capture() {
    use super::{prepare, tests::Workspace};
    use std::fs;

    let home = Workspace::new();
    let workspace = Workspace::new();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let mut capture = Capture {
        home: &home.0,
        session: "fixture",
        turn: "turn",
    };
    let file = workspace.0.join("note");
    fs::write(&file, "before\n").unwrap();
    let patch = "*** Begin Patch\n*** Update File: note\n@@\n-before\n+after\n*** End Patch";
    let plan = prepare(&root.reader(), patch).ok().unwrap();
    let intent = capture.prepare(&root, &workspace.0, &plan).ok().unwrap();
    fs::write(&file, "changed\n").unwrap();
    let err = intent.commit(&plan, &root, &workspace.0).unwrap_err();
    assert_eq!(err.code, "conflict");
    assert_eq!(fs::read_to_string(&file).unwrap(), "changed\n");
    let fresh = prepare(&root.reader(), &patch.replace("-before", "-changed"))
        .ok()
        .unwrap();
    capture
        .prepare(&root, &workspace.0, &fresh)
        .ok()
        .unwrap()
        .commit(&fresh, &root, &workspace.0)
        .ok()
        .unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), "after\n");
}
