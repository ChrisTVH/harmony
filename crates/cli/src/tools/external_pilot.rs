//! One-shot external effects. A folder review never creates an operation ticket.
use harmony_core::{Error, permissions::LocalPolicy};
use harmony_read::external::{CheckedDirectory, ExternalReviews, checked_directory};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

use crate::project_scope::project_read_scope;

const INPUTS: usize = 4;
const INPUT_BYTES: usize = 8192;
const PATCH_BYTES: usize = 24 * 1024;

#[derive(Default)]
pub(super) struct ExternalPilot(Option<PendingEffect>);

struct PendingEffect {
    ticket: String,
    root: PathBuf,
    project: PathBuf,
    identity: [u64; 4],
    operation: Operation,
}

enum Operation {
    Patch { text: String, preimage: String },
    Terminal { command: String, files: Vec<Copy> },
}

struct Copy {
    path: String,
    input: String,
    token: String,
    review: ExternalReviews,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Patch {
    patch_text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Terminal {
    command: String,
    files: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ticket {
    ticket: String,
}

impl ExternalPilot {
    pub(super) fn clear(&mut self) {
        self.0 = None;
    }

    pub(super) fn prepare_patch(&mut self, params: Option<Value>) -> Result<Value, Error> {
        self.clear();
        let (project, directory) = scope("HARMONY_EXTERNAL_PATCH_TRUSTED")?;
        let Patch { patch_text } = parse(params)?;
        if patch_text.len() > PATCH_BYTES {
            return Err(invalid());
        }
        let [device, inode, ..] = directory.identity();
        let preview = serde_json::to_value(harmony_patch::external::preview(
            directory.root(),
            [device, inode],
            &patch_text,
        )?)
        .map_err(|_| invalid())?;
        let preimage = field(&preview, "approval")?.to_owned();
        let diffs = preview
            .get("diffs")
            .and_then(Value::as_array)
            .ok_or_else(invalid)?;
        if diffs.len() != 1 || preview.to_string().len() > 48 * 1024 {
            return Err(invalid());
        }
        self.stage(
            project,
            directory,
            Operation::Patch {
                text: patch_text,
                preimage,
            },
            json!({ "diffs": diffs }),
        )
    }

    pub(super) fn run_patch(&mut self, params: Option<Value>) -> Result<Value, Error> {
        let plan = self.take(params, "HARMONY_EXTERNAL_PATCH_TRUSTED")?;
        let Operation::Patch { text, preimage } = plan.operation else {
            return Err(stale());
        };
        // Patch rechecks the absolute operation policy and exact preimage.
        let [device, inode, ..] = plan.identity;
        let result = serde_json::to_value(harmony_patch::external::apply(
            &plan.root,
            [device, inode],
            &text,
            &preimage,
        )?)
        .map_err(|_| uncertain())?;
        Ok(json!({ "changes": result.get("changes").ok_or_else(uncertain)? }))
    }

    pub(super) fn prepare_terminal(&mut self, params: Option<Value>) -> Result<Value, Error> {
        self.clear();
        let (project, directory) = scope("HARMONY_EXTERNAL_TERMINAL")?;
        let Terminal {
            command,
            files: requested,
        } = parse(params)?;
        if command.trim().is_empty()
            || command.len() > 8192
            || command.contains('\0')
            || requested.is_empty()
            || requested.len() > INPUTS
        {
            return Err(invalid());
        }
        LocalPolicy::load()?
            .without_saved()
            .reviewed_terminal_command(&command, true)?;
        let mut files: Vec<Copy> = Vec::new();
        let mut manifest = Vec::new();
        let mut size = 0;
        for (i, path) in requested.into_iter().enumerate() {
            if files.iter().any(|item| item.path == path) {
                return Err(invalid());
            }
            let mut review = ExternalReviews::default();
            let (preview, bytes) = review.prepare_copy(&project, &path, &directory)?;
            size += bytes;
            if size > INPUT_BYTES {
                return Err(input_limit());
            }
            let input = format!("input-{}.txt", i + 1);
            manifest.push(json!({ "source": field(&preview, "path")?, "input": format!("/tmp/harmony/inputs/{input}"), "bytes": bytes }));
            files.push(Copy {
                path,
                input,
                token: field(&preview, "approval")?.to_owned(),
                review,
            });
        }
        if checked_directory(&project)?.identity() != directory.identity() {
            return Err(stale());
        }
        let preview = json!({ "command": command, "files": manifest });
        self.stage(
            project,
            directory,
            Operation::Terminal { command, files },
            preview,
        )
    }

    pub(super) fn run_terminal(&mut self, params: Option<Value>) -> Result<Value, Error> {
        let plan = self.take(params, "HARMONY_EXTERNAL_TERMINAL")?;
        let Operation::Terminal { command, files } = plan.operation else {
            return Err(stale());
        };
        let mut size = 0;
        let mut copies = Vec::new();
        for mut file in files {
            let read = file.review.read(
                &plan.project,
                Some(json!({ "path": file.path, "approval": file.token })),
            )?;
            let text = field(&read, "text")?;
            size += text.len();
            if size > INPUT_BYTES {
                return Err(input_limit());
            }
            copies.push((file.input, text.to_owned()));
        }
        let terminal = harmony_terminal::Terminal::external_copy_profile(&plan.project)?;
        let prepared = terminal.prepare_external_copies(&command, &plan.root, copies)?;
        check_scope(&plan.project, &plan.root, plan.identity)?;
        let result = terminal
            .exec_external_prepared(field(&prepared, "ticket")?)
            .map_err(external_terminal_error)?;
        let state = result["state"]
            .as_str()
            .filter(|state| matches!(*state, "exited" | "timed_out" | "cancelled"))
            .ok_or_else(unknown_terminal_result)?;
        check_scope(&plan.project, &plan.root, plan.identity).map_err(|_| {
            Error::new(
                "external_result_withheld",
                "The isolated command finished, but its directory is no longer current. Output was withheld.",
            )
        })?;
        if result["output_redacted"] == true {
            return Ok(json!({ "state": state, "output_redacted": true }));
        }
        Ok(json!({
            "state": state,
            "exit_code": result["exit_code"],
            "signal": result["signal"],
            "output": result["output"],
            "more_output": result["more_output"],
            "dropped_bytes": result["dropped_bytes"],
        }))
    }

    fn stage(
        &mut self,
        project: PathBuf,
        directory: CheckedDirectory,
        operation: Operation,
        mut preview: Value,
    ) -> Result<Value, Error> {
        check_scope(&project, directory.root(), directory.identity())?;
        let mut random = [0u8; 16];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| invalid())?;
        let ticket: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        preview["root"] = json!(directory.root());
        preview["ticket"] = json!(ticket);
        if let Some(scope) = directory.review_scope() {
            preview["directory_scope"] = scope.clone();
        }
        if preview.to_string().len() > 60 * 1024 {
            return Err(invalid());
        }
        self.0 = Some(PendingEffect {
            ticket,
            root: directory.root().to_owned(),
            project,
            identity: directory.identity(),
            operation,
        });
        Ok(preview)
    }

    fn take(&mut self, params: Option<Value>, flag: &str) -> Result<PendingEffect, Error> {
        let plan = self.0.take().ok_or_else(stale)?;
        let Ticket { ticket } = parse(params)?;
        if plan.ticket != ticket || !enabled(flag) {
            return Err(stale());
        }
        check_scope(&plan.project, &plan.root, plan.identity)?;
        Ok(plan)
    }
}

fn enabled(flag: &str) -> bool {
    std::env::var("HARMONY_EXTERNAL_DIRECTORY_PILOT").as_deref() == Ok("1")
        && std::env::var(flag).as_deref() == Ok("1")
}

fn scope(flag: &str) -> Result<(PathBuf, CheckedDirectory), Error> {
    if !enabled(flag) {
        return Err(Error::new(
            "external_disabled",
            "This external pilot operation requires explicit operator opt-in.",
        ));
    }
    let (project, _) = project_read_scope().ok_or_else(|| {
        Error::new(
            "workspace_required",
            "Launch inside the designated project with HARMONY_READ_ROOT set to its directory.",
        )
    })?;
    let directory = checked_directory(&project)?;
    Ok((project, directory))
}

fn check_scope(project: &Path, root: &Path, identity: [u64; 4]) -> Result<(), Error> {
    let (current, _) = project_read_scope().ok_or_else(stale)?;
    let directory = checked_directory(&current)?;
    if current != project || directory.root() != root || directory.identity() != identity {
        return Err(stale());
    }
    Ok(())
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, Error> {
    value.get(key).and_then(Value::as_str).ok_or_else(invalid)
}

fn parse<T: DeserializeOwned>(params: Option<Value>) -> Result<T, Error> {
    serde_json::from_value(params.unwrap_or_default()).map_err(|_| invalid())
}

fn input_limit() -> Error {
    Error::new(
        "external_input_limit",
        "External Terminal accepts at most 8192 total UTF-8 bytes.",
    )
}

fn invalid() -> Error {
    Error::new(
        "external_invalid",
        "Invalid bounded external operation parameters or preview.",
    )
}

fn stale() -> Error {
    Error::new(
        "external_changed",
        "The exact external operation or its directory changed. Review it again.",
    )
}

fn uncertain() -> Error {
    Error::new(
        "external_result_unknown",
        "The external patch result could not be confirmed. Verify the file before retrying.",
    )
}

fn unknown_terminal_result() -> Error {
    Error::new(
        "external_result_unknown",
        "The isolated command did not return a final state. Do not retry automatically.",
    )
}

fn external_terminal_error(error: Error) -> Error {
    if error.code == "terminal_result_unknown" {
        unknown_terminal_result()
    } else {
        error
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_uncertain_starts_are_mapped_to_the_external_stop_signal() {
        for (inner, outer) in [
            ("terminal_result_unknown", "external_result_unknown"),
            ("terminal_unavailable", "terminal_unavailable"),
            ("terminal_stale_review", "terminal_stale_review"),
            ("permission_denied", "permission_denied"),
        ] {
            assert_eq!(external_terminal_error(Error::new(inner, "")).code, outer);
        }
    }
}
