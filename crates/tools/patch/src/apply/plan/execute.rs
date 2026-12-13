//! Revalidate and commit an already prepared workspace plan.

use harmony_core::Error;
use serde_json::json;

use crate::apply::filesystem::{FsError, Root, Snapshot};
use crate::apply::report::{Applied, Change};

use super::{Content, Image, MAX_FILE_BYTES, Plan, Planned, conflict, error_at, fs_error};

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
    Write,
    Delete,
    MoveDestination,
    MoveSource,
}

impl Step {
    fn name(self) -> &'static str {
        match self {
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
    fn snapshot(&self, root: &Root, path: &str, image: &Image) -> Result<Snapshot, Error> {
        let actual = match root.read(path, MAX_FILE_BYTES) {
            Err(FsError::Limit) => return Err(conflict()), // The preimage was replaced or grew.
            other => other.map_err(fs_error)?,
        };
        if !self.entries[path].matches(image, &actual) {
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
        for path in self.entries.keys() {
            self.snapshot(root, path, &Image::Original)
                .map_err(|error| error_at(error, Some(path), None))?;
        }
        let mut completed = Vec::with_capacity(self.operations.len());
        for operation in &self.operations {
            let change = operation.change();
            if let Err(failure) = self.commit_operation(root, operation, &mut before_step) {
                let moved_destination = failure.step == Step::MoveSource;
                if completed.is_empty() && !moved_destination {
                    return Err(failure.cause);
                }
                return Err(Error {
                    code: "partial_apply",
                    message: "Some changes were applied. Verify the workspace before retrying.",
                    data: Some(json!({
                        "completed": completed,
                        "failed": { "change": change, "step": failure.step.name(),
                            "destination_written": moved_destination, "code": failure.cause.code }
                    })),
                });
            }
            completed.push(change);
        }
        Ok(Applied {
            changes: completed,
            diffs: Vec::new(),
        })
    }

    fn commit_operation(
        &self,
        root: &Root,
        operation: &Planned,
        before_step: &mut impl FnMut(Step) -> Result<(), FsError>,
    ) -> Result<(), FailedStep> {
        let mut execute = |step, path: &str, image: &Image, content: Option<&Content>| {
            let wrap = |cause| FailedStep {
                step,
                cause: error_at(cause, Some(path), None),
            };
            before_step(step).map_err(fs_error).map_err(wrap)?;
            let expected = self.snapshot(root, path, image).map_err(wrap)?;
            match content {
                Some(after) => root.write(path, &expected, &after.bytes, after.mode, after.owner),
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
                self.snapshot(root, from, source)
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
