//! Owns live processes, queued input and pending reviews.
mod review;

use super::{
    Result, TICK, invalid,
    request::{Action, Call, Input},
};
use crate::{
    isolation::Selection, process::Process, snapshot_worker::SnapshotWorker, workdir::Workspace,
};
use harmony_core::Error;
use review::Prepared;
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::Arc,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const RETENTION: Duration = Duration::from_secs(60);
const MAX_UNOBSERVED_FOREGROUND: Duration = Duration::from_secs(5);
const FOREGROUND_REAP_GRACE: Duration = Duration::from_millis(250);

type InputResult = (String, Duration, usize, u64, &'static str);

pub(super) struct State {
    root: Arc<Workspace>,
    snapshot_worker: SnapshotWorker,
    selection: Option<Selection>,
    prefix: String,
    next: u64,
    sessions: BTreeMap<String, Process>,
    prepared: BTreeMap<String, Prepared>,
}

impl State {
    pub(super) fn new(root: Workspace, selection: Option<Selection>) -> Self {
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        Self {
            root: Arc::new(root),
            snapshot_worker: SnapshotWorker::default(),
            selection,
            prefix: format!("{:x}-{epoch:x}", std::process::id()),
            next: 0,
            sessions: BTreeMap::new(),
            prepared: BTreeMap::new(),
        }
    }

    pub(super) fn tick(&mut self) {
        for process in self.sessions.values_mut() {
            process.tick();
        }
        self.sessions
            .retain(|_, p| p.finished.is_none_or(|at| at.elapsed() < RETENTION));
    }

    pub(super) fn handle(&mut self, call: Call) -> Result {
        let mut wait_without_output = false;
        let mut external = false;
        let (id, wait, accepted, before, input_status) = match call {
            Call::Prepare(request) => return self.prepare(request),
            Call::Discard(ticket) => {
                return Ok(json!({"discarded": self.prepared.remove(&ticket.ticket).is_some()}));
            }
            Call::CheckPrepared(ticket) => {
                let review = self.prepared.get(&ticket.ticket).ok_or_else(stale)?;
                if let Some(directory) = &review.external_dir {
                    Self::check_external(directory, &review.command, &self.root)?;
                } else {
                    harmony_core::permissions::LocalPolicy::load()?
                        .reviewed_terminal_command(&review.command, review.snapshot.is_some())?;
                }
                if let Some(selection) = &self.selection {
                    Self::validate_isolated_reads(&self.root, selection)?;
                }
                if !self.root.still_current(&review.cwd) {
                    return Err(stale());
                }
                return Ok(json!({"checked": true}));
            }
            Call::ExecPrepared(ticket) => {
                let review = self.prepared.remove(&ticket.ticket).ok_or_else(stale)?;
                if ticket.wait_without_output
                    && (review.snapshot.is_none()
                        || review.tty
                        || review.timeout > MAX_UNOBSERVED_FOREGROUND)
                {
                    return Err(invalid(
                        "Waiting without output requires an isolated pipe command limited to five seconds.",
                    ));
                }
                wait_without_output = ticket.wait_without_output;
                external = review.external_dir.is_some();
                let (id, wait) = self.start(review)?;
                (id, wait, 0, 0, "none")
            }
            Call::Exec(request) => {
                if !request.scratch_inputs.is_empty() || request.capture_stdout {
                    return Err(invalid(
                        "Scratch inputs and stdout capture require terminal.prepare.",
                    ));
                }
                // Direct protocol clients are responsible for operator consent.
                let review = self.validated(request)?;
                let (id, wait) = self.start(review)?;
                (id, wait, 0, 0, "none")
            }
            Call::Status(request) => {
                let id = request.session_id;
                harmony_core::permissions::LocalPolicy::load()?
                    .unprompted("terminal.observe", &[id.as_str()])?;
                let session = self.sessions.get(&id).ok_or_else(unknown)?;
                return Ok(session.status(&id));
            }
            Call::TakeStdout(request) => {
                let id = request.session_id;
                harmony_core::permissions::LocalPolicy::load()?
                    .unprompted("terminal.observe", &[id.as_str()])?;
                let session = self.sessions.get_mut(&id).ok_or_else(unknown)?;
                return Ok(session.take_stdout(&id));
            }
            Call::Stop(request) => {
                let id = request.session_id;
                harmony_core::permissions::LocalPolicy::load()?
                    .unprompted("terminal.cancel", &[id.as_str()])?;
                let session = self.sessions.get_mut(&id).ok_or_else(unknown)?;
                session.finish("cancelled");
                return Ok(session.redacted_status(&id));
            }
            Call::Input(request) => self.input(request)?,
        };
        let can_observe = harmony_core::permissions::LocalPolicy::load()?
            .unprompted("terminal.observe", &[id.as_str()])
            .is_ok();
        let until = if external || (wait_without_output && !can_observe) {
            self.sessions.get(&id).ok_or_else(unknown)?.deadline + FOREGROUND_REAP_GRACE
        } else {
            Instant::now() + wait
        };
        loop {
            self.tick();
            let session = self.sessions.get_mut(&id).ok_or_else(unknown)?;
            if session.finished.is_some() || Instant::now() >= until {
                if external && session.finished.is_none() {
                    session.finish("timed_out");
                    self.sessions.remove(&id);
                    return Err(Error::new(
                        "terminal_timeout",
                        "The isolated external command exceeded its deadline.",
                    ));
                }
                let mut result = if can_observe {
                    session.snapshot(&id, accepted, before, input_status)
                } else {
                    session.redacted_status(&id)
                };
                if external {
                    self.sessions.remove(&id);
                    if let Some(result) = result.as_object_mut() {
                        result.remove("session_id");
                    }
                }
                return Ok(result);
            }
            thread::sleep(TICK.min(until.saturating_duration_since(Instant::now())));
        }
    }

    fn input(&mut self, request: Input) -> std::result::Result<InputResult, Error> {
        let wait = wait(request.wait_ms)?;
        if request.chars.len() > 4096
            || (request.action != Action::Send && !request.chars.is_empty())
        {
            return Err(invalid(
                "Input is limited to 4096 UTF-8 bytes and cannot be combined with EOF or cancel.",
            ));
        }
        let session = self
            .sessions
            .get_mut(&request.session_id)
            .ok_or_else(unknown)?;
        let policy = harmony_core::permissions::LocalPolicy::load()?;
        let resource = &[request.session_id.as_str()];
        match request.action {
            Action::Cancel => policy.unprompted("terminal.cancel", resource)?,
            _ => {
                policy.unprompted("terminal.observe", resource)?;
                if request.action != Action::Send || !request.chars.is_empty() {
                    policy.reviewed("terminal.input", resource)?;
                }
            }
        }
        let before = session.input_total();
        let (accepted, input_status) = match request.action {
            Action::Cancel => {
                session.finish("cancelled");
                (0, "none")
            }
            Action::Eof if session.tty => {
                return Err(invalid("EOF by closing stdin is only available for pipes."));
            }
            Action::Eof => (0, session.request_eof()),
            Action::Send if request.chars.is_empty() => (0, "none"),
            Action::Send => session.enqueue(request.chars.into_bytes()),
        };
        Ok((request.session_id, wait, accepted, before, input_status))
    }
}

impl Drop for State {
    fn drop(&mut self) {
        for process in self.sessions.values_mut() {
            process.finish("cancelled");
        }
        // Give ordinary children time to be reaped without letting kernel I/O
        // stalls hold up the session shutdown indefinitely.
        let until = Instant::now() + Duration::from_millis(250);
        while self.sessions.values().any(|p| p.finished.is_none()) && Instant::now() < until {
            self.tick();
            thread::sleep(TICK);
        }
    }
}

fn wait(ms: Option<u64>) -> std::result::Result<Duration, Error> {
    let ms = ms.unwrap_or(100);
    if ms > 1000 {
        return Err(invalid("wait_ms must be 0–1000."));
    }
    Ok(Duration::from_millis(ms))
}

fn unknown() -> Error {
    Error::new(
        "terminal_session_not_found",
        "Terminal session does not exist or has expired.",
    )
}

fn stale() -> Error {
    Error::new(
        "terminal_stale_review",
        "The reviewed working directory changed or the review is no longer pending; review again before starting.",
    )
}
