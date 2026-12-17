//! Revalidate and commit an already prepared workspace plan.

use std::collections::BTreeMap;

use harmony_core::Error;
use serde_json::json;

use crate::apply::filesystem::{FsError, ParentIdentity, Root, Snapshot};
use crate::apply::report::{Applied, Change};

use super::{
    Content, Image, MAX_FILE_BYTES, Plan, Planned, conflict, error_at, fs_error, parent_leaf,
};

impl Planned {
    pub(super) fn change(&self) -> Change {
        match self {
            Self::Write {
                path, new: true, ..
            } => Change::Added { path: path.clone() },
            Self::Write {
                path, new: false, ..
            } => Change::Updated { path: path.clone() },
            Self::Delete { path, .. } => Change::Deleted { path: path.clone() },
            Self::Move { from, path, .. } => Change::Moved {
                from: from.clone(),
                path: path.clone(),
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
    CreateDirectory,
    Write,
    Delete,
    MoveDestination,
    MoveSource,
}

impl Step {
    fn name(self) -> &'static str {
        match self {
            Self::CreateDirectory => "create_directory",
            Self::Write => "write",
            Self::Delete => "delete",
            Self::MoveDestination => "move_destination",
            Self::MoveSource => "move_source",
        }
    }
}

struct FailedStep {
    step: Step,
    cause: Error,
}

impl Plan {
    fn snapshot(
        &self,
        root: &Root,
        path: &str,
        image: &Image,
        created: &BTreeMap<&str, ParentIdentity>,
    ) -> Result<Snapshot, Error> {
        let actual = match root.read(path, MAX_FILE_BYTES) {
            Err(FsError::Limit) => return Err(conflict()), // The preimage was replaced or grew.
            other => other.map_err(fs_error)?,
        };
        let entry = &self.entries[path];
        let parent = entry
            .original
            .as_ref()
            .map(|original| &original.parent)
            .or_else(|| created.get(parent_leaf(path).0))
            .ok_or_else(conflict)?;
        if !entry.matches(image, &actual, parent) {
            return Err(conflict());
        }
        Ok(actual)
    }

    pub(super) fn commit(
        &self,
        root: &Root,
        mut before_step: impl FnMut(Step) -> Result<(), FsError>,
    ) -> Result<Applied, Error> {
        // Revalidate the whole preimage set before the first write. Later writes
        // recheck again, using the real descriptor of the immediate target.
        let mut created = BTreeMap::new();
        for (path, expected) in &self.directories {
            if &root
                .directory(path)
                .map_err(fs_error)
                .map_err(|error| error_at(error, Some(path), None))?
                != expected
            {
                return Err(error_at(conflict(), Some(path), None));
            }
        }
        for (path, entry) in &self.entries {
            if entry.original.is_some() {
                self.snapshot(root, path, &Image::Original, &created)
                    .map_err(|error| error_at(error, Some(path), None))?;
            }
        }

        let mut completed = Vec::with_capacity(self.operations.len());
        // Ordered path keys put every missing ancestor before its descendants.
        for (path, _) in self
            .directories
            .iter()
            .filter(|(_, identity)| identity.is_none())
        {
            let change = Change::CreatedDirectory { path: path.clone() };
            let parent = parent_leaf(path).0;
            let create = || {
                let expected = self
                    .directories
                    .get(parent)
                    .and_then(Option::as_ref)
                    .or_else(|| created.get(parent))
                    .ok_or(FsError::Conflict)?;
                root.create_directory(path, expected)
            };
            let identity = before_step(Step::CreateDirectory)
                .and_then(|()| create())
                .map_err(|error| {
                    failure(
                        &completed,
                        &change,
                        Step::CreateDirectory,
                        error_at(fs_error(error), Some(path), None),
                    )
                })?;
            completed.push(change);
            created.insert(path.as_str(), identity);
        }
        for operation in &self.operations {
            let change = operation.change();
            if let Err(failed) = self.commit_operation(root, operation, &created, &mut before_step)
            {
                return Err(failure(&completed, &change, failed.step, failed.cause));
            }
            completed.push(change);
        }
        Ok(Applied {
            changes: completed,
            diffs: Vec::new(),
            confinement: None,
        })
    }

    fn commit_operation(
        &self,
        root: &Root,
        operation: &Planned,
        created: &BTreeMap<&str, ParentIdentity>,
        before_step: &mut impl FnMut(Step) -> Result<(), FsError>,
    ) -> Result<(), FailedStep> {
        let mut execute = |step, path: &str, image: &Image, content: Option<&Content>| {
            let wrap = |cause| FailedStep {
                step,
                cause: error_at(cause, Some(path), None),
            };
            before_step(step).map_err(fs_error).map_err(wrap)?;
            let expected = self.snapshot(root, path, image, created).map_err(wrap)?;
            match content {
                Some(after) => root.write(
                    path,
                    &expected,
                    &after.bytes,
                    after.mode,
                    after.owner,
                    after.label.as_deref(),
                ),
                None => root.delete(path, &expected),
            }
            .map_err(fs_error)
            .map_err(wrap)
        };
        match operation {
            Planned::Write {
                path,
                before,
                after,
                ..
            } => execute(Step::Write, path, before, Some(after)),
            Planned::Delete { path, before } => execute(Step::Delete, path, before, None),
            Planned::Move {
                from,
                path,
                source,
                destination,
                after,
            } => {
                self.snapshot(root, from, source, created)
                    .map_err(|cause| FailedStep {
                        step: Step::MoveDestination,
                        cause: error_at(cause, Some(from), None),
                    })?;
                execute(Step::MoveDestination, path, destination, Some(after))?;
                execute(Step::MoveSource, from, source, None)
            }
        }
    }
}

fn failure(completed: &[Change], change: &Change, step: Step, cause: Error) -> Error {
    let moved_destination = step == Step::MoveSource;
    if completed.is_empty() && !moved_destination {
        return cause;
    }
    Error {
        code: "partial_apply",
        message: "Some changes were applied. Verify the workspace before retrying.",
        data: Some(json!({
            "completed": completed,
            "failed": { "change": change, "step": step.name(),
                "path": cause.data.as_ref().and_then(|data| data.get("path")),
                "destination_written": moved_destination, "code": cause.code }
        })),
    }
}
