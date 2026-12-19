//! Prepare, verify and start reviewed commands without changing their authority.
use super::super::{Result, TICK, request::Exec};
use super::{State, invalid, stale, wait};
use crate::{
    isolation::{SCRATCH_PATH, Selection, Snapshot, TMPFS_BYTES, Toolchain},
    process::{Process, Shell, SpawnFailure},
    workdir::{WorkingDir, Workspace},
};
use harmony_core::Error;
use serde_json::json;
use std::{io, path::PathBuf, sync::Arc, time::Duration};

const MAX_PROCESSES: usize = 8;
const MAX_RETAINED: usize = 32;
const MAX_PREPARED: usize = 8;
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) struct Prepared {
    pub(super) external_dir: Option<PathBuf>,
    pub(super) command: String,
    pub(super) shell: Shell,
    pub(super) cwd: WorkingDir,
    pub(super) snapshot: Option<Snapshot>,
    pub(super) wait: Duration,
    pub(super) timeout: Duration,
    pub(super) tty: bool,
    pub(super) capture_stdout: bool,
    pub(super) network_origins: Vec<String>,
}

impl State {
    pub(super) fn validated(&mut self, request: Exec) -> std::result::Result<Prepared, Error> {
        if request.external_dir.is_some()
            && self.selection.as_ref().is_none_or(|selection| {
                selection.toolchain() != Toolchain::Minimal || selection.files().next().is_some()
            })
        {
            return Err(invalid(
                "External copies require an empty isolated workspace profile.",
            ));
        }
        let wait = wait(request.wait_ms)?;
        let timeout = request.timeout_ms.unwrap_or(120_000);
        if request.network_origins.as_ref().is_some_and(Vec::is_empty) {
            return Err(invalid(
                "An explicit network approval needs at least one registry origin.",
            ));
        }
        let origins = request.network_origins.unwrap_or_default();
        if !origins.is_empty() {
            if request.external_dir.is_some()
                || request.tty
                || request.capture_stdout
                || !request.scratch_inputs.is_empty()
                || wait.is_zero()
                || self
                    .selection
                    .as_ref()
                    .is_none_or(|s| s.toolchain() != Toolchain::System)
            {
                return Err(invalid(
                    "Network requires an isolated foreground system toolchain command with fresh review.",
                ));
            }
            crate::network::validate(&origins)
                .map_err(|_| invalid("Invalid approved public registry origins."))?;
            let policy = harmony_core::permissions::LocalPolicy::load()?;
            for origin in &origins {
                policy.reviewed("web.fetch", &[origin])?;
            }
        }
        if !(1..=600_000).contains(&timeout)
            || request.command.trim().is_empty()
            || request.command.len() > 8192
            || request.command.contains('\0')
        {
            return Err(invalid(
                "Command must contain 1–8192 UTF-8 bytes without NUL; timeout_ms must be 1–600000.",
            ));
        }
        let workdir = request.workdir.unwrap_or_else(|| PathBuf::from("."));
        let scratch = request.scratch_inputs;
        if request.capture_stdout && (self.selection.is_none() || request.tty || timeout > 10_000) {
            return Err(invalid(
                "Capturing stdout requires isolated pipes and a timeout of at most ten seconds.",
            ));
        }
        if self.selection.is_none() && !scratch.is_empty() {
            return Err(invalid(
                "Scratch inputs require isolated Terminal and an exact command review.",
            ));
        }
        let selection = self.selection.clone();
        let root = Arc::clone(&self.root);
        let command = request.command.clone();
        let external = request.external_dir.clone();
        let shell = request.shell;
        let (cwd, snapshot) = self.with_review_deadline(move || {
            if let Some(directory) = external {
                Self::check_external(&directory, &command, &root)?;
            }
            harmony_core::permissions::LocalPolicy::load()?
                .reviewed_terminal_command(&command, selection.is_some())?;
            let cwd = Self::resolve_workdir(&root, &workdir, shell)?;
            let Some(selection) = selection else {
                return Ok((cwd, None));
            };
            Self::validate_isolated_reads(&root, &selection)?;
            let snapshot = selection.snapshot(&root, scratch).map_err(|_| Error::new(
                "terminal_isolation_unavailable",
                "Bubblewrap or the approved file snapshot is unavailable. Terminal did not start.",
            ))?;
            Ok((cwd, Some(snapshot)))
        })?;
        Ok(Prepared {
            network_origins: origins,
            external_dir: request.external_dir,
            command: request.command,
            shell: request.shell,
            cwd,
            snapshot,
            wait,
            timeout: Duration::from_millis(timeout),
            tty: request.tty,
            capture_stdout: request.capture_stdout,
        })
    }

    fn resolve_workdir(
        root: &Workspace,
        workdir: &std::path::Path,
        shell: Shell,
    ) -> std::result::Result<WorkingDir, Error> {
        if shell == Shell::Bash && !std::path::Path::new(shell.executable()).is_file() {
            return Err(Error::new(
                "terminal_shell_unavailable",
                "Bash is not installed at /bin/bash.",
            ));
        }
        root.resolve(workdir).map_err(|_| invalid("Working directory must be accessible inside the opted-in workspace without symlinks."))
    }

    fn with_review_deadline<T: Send + 'static>(
        &mut self,
        task: impl FnOnce() -> std::result::Result<T, Error> + Send + 'static,
    ) -> std::result::Result<T, Error> {
        let mut worker = std::mem::take(&mut self.snapshot_worker);
        let outcome = worker.run(SNAPSHOT_TIMEOUT, TICK, move || Ok(task()), || self.tick());
        self.snapshot_worker = worker;
        outcome.map_err(|error| match error.kind() {
            io::ErrorKind::TimedOut => Error::new(
                "terminal_snapshot_timeout",
                "Checking the terminal workspace or snapshot timed out. Terminal did not start.",
            ),
            io::ErrorKind::WouldBlock => Error::new(
                "terminal_snapshot_busy",
                "The previous workspace or snapshot check is still stopping. Terminal did not start.",
            ),
            _ => Error::new(
                "terminal_isolation_unavailable",
                "Bubblewrap or the approved file snapshot is unavailable. Terminal did not start.",
            ),
        })?
    }

    pub(super) fn prepare(&mut self, request: Exec) -> Result {
        if self.prepared.len() >= MAX_PREPARED {
            return Err(Error::new(
                "terminal_review_limit",
                "Too many pending command reviews.",
            ));
        }
        let review = self.validated(request)?;
        self.next += 1;
        let ticket = format!("{}-review-{}", self.prefix, self.next);
        let mut response = json!({
            "ticket": ticket,
            "cwd": review.cwd.display,
            "command": review.command,
            "shell": review.shell,
            "tty": review.tty,
            "timeout_ms": review.timeout.as_millis(),
        });
        if let Some(snapshot) = &review.snapshot {
            response["review_required"] = json!(
                !review.network_origins.is_empty()
                    || review.external_dir.is_some()
                    || review.capture_stdout
                    || snapshot.imports().next().is_some()
                    || harmony_core::permissions::LocalPolicy::load()?
                        .protected_review("terminal.exec", &[&review.command])
            );
            response["isolation"] = json!({
                "mode": "bubblewrap-v1",
                "files": snapshot.files().collect::<Vec<_>>(),
                "scratch": {"path": SCRATCH_PATH, "tmpfs_bytes": TMPFS_BYTES},
            });
            if snapshot.toolchain() == Toolchain::System {
                response["isolation"]["toolchain"] = json!("system");
                response["isolation"]["home_tools"] = json!(snapshot.home_tools.identities());
            }
            if !review.network_origins.is_empty() {
                response["isolation"]["network_origins"] = json!(&review.network_origins);
            }
            let imports = snapshot.imports().collect::<Vec<_>>();
            if !imports.is_empty() {
                response["isolation"]["imports"] = json!(imports);
            }
            if review.capture_stdout {
                response["isolation"]["stdout_capture"] = json!(true);
            }
        }
        if response.to_string().len() > 60 * 1024 {
            return Err(invalid(
                "The command review exceeds the response size limit.",
            ));
        }
        self.prepared.insert(ticket, Arc::new(review));
        Ok(response)
    }

    pub(super) fn validate_isolated_reads(
        root: &Workspace,
        selection: &Selection,
    ) -> std::result::Result<(), Error> {
        let policy = harmony_core::permissions::LocalPolicy::load_workspace(Some(root.root()))?;
        for file in selection.files() {
            policy.workspace_path(
                "read",
                file.to_str()
                    .ok_or_else(|| invalid("Invalid snapshot path."))?,
            )?;
        }
        Ok(())
    }

    pub(super) fn check_external(
        directory: &std::path::Path,
        command: &str,
        project: &Workspace,
    ) -> std::result::Result<(), Error> {
        let scope = directory
            .to_str()
            .ok_or_else(|| invalid("Invalid external directory."))?;
        if !directory.is_absolute()
            || directory.canonicalize().ok().as_deref() != Some(directory)
            || directory.starts_with(project.root())
            || project.root().starts_with(directory)
        {
            return Err(invalid(
                "External directory is not separate from the project.",
            ));
        }
        let policy = harmony_core::permissions::LocalPolicy::load()?.without_saved();
        if !policy.is_named() {
            return Err(invalid(
                "An explicit named external directory policy is required.",
            ));
        }
        policy.reviewed("external_directory", &[scope])?;
        policy.reviewed_terminal_command(command, true)
    }

    // The worker can only inspect a pinned review, never start a process.
    // A check keeps the ticket; execution consumes it before verification.
    pub(super) fn verify(
        &mut self,
        review: Arc<Prepared>,
        require_no_fresh_review: bool,
    ) -> std::result::Result<(), Error> {
        let root = Arc::clone(&self.root);
        let selection = self.selection.clone();
        self.with_review_deadline(move || {
            let policy = harmony_core::permissions::LocalPolicy::load()?;
            if let Some(directory) = &review.external_dir {
                if selection.is_none() {
                    return Err(invalid("External copies require an isolated workspace."));
                }
                Self::check_external(directory, &review.command, &root)?;
            } else {
                policy.reviewed_terminal_command(&review.command, review.snapshot.is_some())?;
            }
            for origin in &review.network_origins {
                policy.reviewed("web.fetch", &[origin])?;
            }
            if require_no_fresh_review
                && (!review.network_origins.is_empty()
                    || review.external_dir.is_some()
                    || review.tty
                    || review.capture_stdout
                    || review
                        .snapshot
                        .as_ref()
                        .is_none_or(|snapshot| snapshot.imports().next().is_some())
                    || policy.protected_review("terminal.exec", &[&review.command]))
            {
                return Err(Error::new(
                    "terminal_fresh_review_required",
                    "An interactive review is required for this terminal command.",
                ));
            }
            if let Some(selection) = selection {
                Self::validate_isolated_reads(&root, &selection)?;
                selection.toolchain().verify().map_err(|_| {
                    Error::new(
                        "terminal_isolation_unavailable",
                        "The approved system toolchain is unavailable. Terminal did not start.",
                    )
                })?;
            }
            if review
                .snapshot
                .as_ref()
                .is_some_and(|s| !s.home_tools.unchanged())
            {
                return Err(stale());
            }
            if !root.still_current(&review.cwd) {
                return Err(stale());
            }
            Ok(())
        })
    }

    pub(super) fn start(
        &mut self,
        review: Arc<Prepared>,
        require_no_fresh_review: bool,
    ) -> std::result::Result<(String, Duration), Error> {
        self.verify(Arc::clone(&review), require_no_fresh_review)?;
        check_capacity(
            self.sessions.len(),
            self.sessions
                .values()
                .filter(|p| p.finished.is_none())
                .count(),
        )?;
        let mut process = Process::spawn(
            &review.command,
            review.shell,
            &review.cwd,
            review.snapshot.as_ref(),
            review.timeout,
            review.tty,
            review.capture_stdout,
            &review.network_origins,
        )
        .map_err(|failure| match failure {
            SpawnFailure::BeforeStart => Error::new(
                "terminal_spawn_failed",
                "The local shell or PTY could not be started.",
            ),
            SpawnFailure::AfterStart => super::super::unknown_result(),
        })?;
        self.next += 1;
        let id = format!("{}-{}", self.prefix, self.next);
        if review.external_dir.is_some() {
            process.request_eof();
        }
        self.sessions.insert(id.clone(), process);
        Ok((id, review.wait))
    }
}

fn check_capacity(total: usize, active: usize) -> std::result::Result<(), Error> {
    if total >= MAX_RETAINED {
        return Err(Error::new(
            "terminal_session_limit",
            "All 32 session slots are occupied. Wait for completed results to expire 60 seconds after completion.",
        ));
    }
    if active >= MAX_PROCESSES {
        return Err(Error::new(
            "terminal_session_limit",
            "Eight commands are active. Wait for a command to finish or stop an active one.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retained_capacity_takes_priority_over_stopping_a_live_command() {
        assert!(check_capacity(MAX_RETAINED - 1, MAX_PROCESSES - 1).is_ok());
        let active = check_capacity(MAX_PROCESSES, MAX_PROCESSES).unwrap_err();
        let retained = check_capacity(MAX_RETAINED, 0).unwrap_err();
        assert_eq!(active.code, "terminal_session_limit");
        assert_eq!(retained.code, active.code);
        assert_ne!(active.message, retained.message);
        assert_eq!(
            check_capacity(MAX_RETAINED, MAX_PROCESSES)
                .unwrap_err()
                .message,
            retained.message
        );
    }
}
