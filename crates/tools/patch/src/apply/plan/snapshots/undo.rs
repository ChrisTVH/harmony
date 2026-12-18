//! Coalesce a turn, verify every postimage and apply one reviewed inverse.
use std::{collections::BTreeMap, path::Path};

use harmony_core::{Error, permissions::LocalPolicy};
use ring::digest::{Context, SHA256};
use serde_json::{Value, json};

use super::super::MAX_PATH_BYTES;
use super::{
    ImageData, MAX_CHANGES, MAX_FILE_BYTES, Scope, State, Store, Transition, fs_error, invalid,
    limit, scope, stale, unavailable, unresolved, valid_token,
};
use crate::apply::filesystem::{Root, Snapshot, validate_path};

struct UndoFile<'a> {
    first: &'a Transition,
    last: &'a Transition,
    actual: Snapshot,
}

fn incomplete(completed: &[&str]) -> Error {
    let mut error = Error::new(
        "snapshot_undo_partial",
        "Snapshot undo did not finish. Check the workspace; do not retry automatically.",
    );
    error.data = Some(json!({ "completed": completed }));
    error
}

pub(super) fn run(
    workspace: &Path,
    home: &Path,
    dedicated: bool,
    target: Scope,
    approval: Option<&str>,
) -> Result<Value, Error> {
    if !valid_token(&target.session_id) || !valid_token(&target.turn_id) {
        return Err(invalid());
    }
    let absent = || {
        if approval.is_none() {
            Ok(json!({"status":"none"}))
        } else {
            Err(stale())
        }
    };
    let root = Root::open(workspace, dedicated).map_err(fs_error)?;
    let Some(store) = Store::open(home, &target.session_id, false)? else {
        return absent();
    };
    let mut journal = store.read()?.ok_or_else(unavailable)?;
    let Some(first) = journal
        .records
        .iter()
        .position(|record| record.turn == target.turn_id)
    else {
        if journal
            .records
            .iter()
            .any(|record| matches!(record.state, State::Preparing | State::Undoing))
        {
            return Err(unresolved());
        }
        return absent();
    };

    scope(&journal, &root, workspace, &target.session_id)?;
    let policy = LocalPolicy::load_workspace(Some(workspace))?.without_saved();
    let mut history: BTreeMap<&str, (&Transition, &Transition)> = BTreeMap::new();
    for record in &journal.records[first..] {
        if record.turn != target.turn_id {
            if record.state == State::Undone {
                continue;
            }
            return Err(stale());
        }
        if record.state != State::Applied {
            return Err(unresolved());
        }
        if record.changes.is_empty() || record.changes.len() > MAX_CHANGES {
            return Err(limit());
        }
        for (path, transition) in &record.changes {
            if path.len() > MAX_PATH_BYTES
                || transition.after_parent.is_none()
                || [transition.before.as_ref(), transition.after.as_ref()]
                    .into_iter()
                    .flatten()
                    .any(|image| !image.valid())
            {
                return Err(unavailable());
            }
            validate_path(path).map_err(fs_error)?;
            policy.workspace_path("read", path)?;
            policy.reviewed_paths("patch.apply", &[path])?;
            if let Some((_, previous)) = history.get_mut(path.as_str()) {
                if transition.before != previous.after
                    || transition.before_parent != previous.after_parent
                {
                    return Err(stale());
                }
                *previous = transition;
            } else {
                history.insert(path.as_str(), (transition, transition));
            }
        }
    }
    if history.len() > MAX_CHANGES {
        return Err(limit());
    }

    let mut files = BTreeMap::new();
    for (path, (first, last)) in history {
        let actual = root.read(path, MAX_FILE_BYTES).map_err(|_| stale())?;
        if Some(&actual.parent) != last.after_parent.as_ref()
            || ImageData::from_snapshot(&actual)? != last.after
        {
            return Err(stale());
        }
        files.insert(
            path,
            UndoFile {
                first,
                last,
                actual,
            },
        );
    }

    let mut digest = Context::new(&SHA256);
    digest.update(b"harmony-patch-snapshot-undo-v1\0");
    let serialized = serde_json::to_vec(&(&journal, &target.turn_id)).map_err(|_| unavailable())?;
    digest.update(&serialized);
    for (path, file) in &files {
        digest.update(
            &serde_json::to_vec(&(
                path,
                &file.actual.parent,
                file.actual
                    .file
                    .as_ref()
                    .map(|image| image.fingerprint_metadata()),
            ))
            .map_err(|_| unavailable())?,
        );
    }
    let approved = digest
        .finish()
        .as_ref()
        .iter()
        .fold(String::new(), |mut text, byte| {
            use std::fmt::Write;
            write!(text, "{byte:02x}").expect("write to String");
            text
        });
    let Some(approval) = approval else {
        return Ok(
            json!({"status":"ready","approval":approved,"paths":files.keys().collect::<Vec<_>>()}),
        );
    };
    if approved != approval {
        return Err(stale());
    }

    // Verify all candidate files just before sealing the intent. Each
    // descriptor-backed mutation checks its exact preimage again.
    for (path, file) in &files {
        if root.read(path, MAX_FILE_BYTES).map_err(|_| stale())? != file.actual {
            return Err(stale());
        }
    }
    let mut mutations = Vec::new();
    for (path, file) in files {
        if file.first.before != file.last.after {
            mutations.push((path.to_owned(), file.first.before.clone(), file.actual));
        }
    }
    for record in &mut journal.records {
        if record.turn == target.turn_id {
            record.state = State::Undoing;
        }
    }
    store.write(&journal)?;
    let mut completed = Vec::new();
    for (path, before, actual) in &mutations {
        let result = root
            .verify_boundary(workspace)
            .and_then(|()| root.verify_same_root(workspace))
            .and_then(|()| match before {
                Some(image) => root.write(
                    path,
                    actual,
                    image.contents.as_bytes(),
                    image.mode,
                    Some(image.owner),
                    image.label.as_deref(),
                ),
                None => root.delete(path, actual),
            });
        if result.is_err() {
            return Err(incomplete(&completed));
        }
        completed.push(path.as_str());
    }
    for (path, before, expected) in &mutations {
        let image = root
            .read(path, MAX_FILE_BYTES)
            .map_err(|_| incomplete(&completed))?;
        if image.parent != expected.parent
            || ImageData::from_snapshot(&image).map_err(|_| incomplete(&completed))? != *before
        {
            return Err(incomplete(&completed));
        }
    }
    verify_publication_scope(&root, workspace, &completed)?;
    for record in &mut journal.records {
        if record.turn == target.turn_id {
            record.state = State::Undone;
        }
    }
    store.write(&journal).map_err(|_| incomplete(&completed))?;
    Ok(json!({"status":"undone"}))
}

fn verify_publication_scope(
    root: &Root,
    workspace: &Path,
    completed: &[&str],
) -> Result<(), Error> {
    root.verify_boundary(workspace)
        .and_then(|()| root.verify_same_root(workspace))
        .map_err(|_| incomplete(completed))
}

#[test]
fn final_receipt_requires_the_named_workspace_to_match_the_open_root() {
    use super::super::tests::Workspace;
    let original = Workspace::new();
    let different = Workspace::new();
    let root = Root::open(&original.0, false).ok().unwrap();
    let err = verify_publication_scope(&root, &different.0, &["restored"]).unwrap_err();
    assert_eq!(err.code, "snapshot_undo_partial");
    assert_eq!(err.data.unwrap()["completed"], json!(["restored"]));
}
