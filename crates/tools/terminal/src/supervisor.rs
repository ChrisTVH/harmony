use harmony_core::Error;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io,
    path::PathBuf,
    sync::{Arc, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::{
    CHECK_PREPARED, DISCARD, EXEC, EXEC_PREPARED, PREPARE, STATUS, STOP,
    isolation::{Selection, Snapshot},
    process::{Process, Shell},
    snapshot_worker::SnapshotWorker,
    workdir::{WorkingDir, Workspace},
};

const TICK: Duration = Duration::from_millis(10);
const RETENTION: Duration = Duration::from_secs(60);
const MAX_PROCESSES: usize = 8;
const MAX_RETAINED: usize = 32;
const MAX_PREPARED: usize = 8;
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_UNOBSERVED_FOREGROUND: Duration = Duration::from_secs(5);
const FOREGROUND_REAP_GRACE: Duration = Duration::from_millis(250);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Exec {
    command: String,
    #[serde(default)]
    shell: Shell,
    workdir: Option<PathBuf>,
    #[serde(default)]
    tty: bool,
    wait_ms: Option<u64>,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    session_id: String,
    #[serde(default)]
    chars: String,
    #[serde(default)]
    action: Action,
    wait_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {
    session_id: String,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    #[default]
    Send,
    Eof,
    Cancel,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ticket {
    ticket: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExecuteTicket {
    ticket: String,
    #[serde(default)]
    wait_without_output: bool,
}

struct Prepared {
    command: String,
    shell: Shell,
    cwd: WorkingDir,
    snapshot: Option<Snapshot>,
    wait: Duration,
    timeout: Duration,
    tty: bool,
}

enum Call {
    Exec(Exec),
    Prepare(Exec),
    CheckPrepared(Ticket),
    ExecPrepared(ExecuteTicket),
    Discard(Ticket),
    Input(Input),
    Status(Status),
    Stop(Status),
}

type Result = std::result::Result<Value, Error>;
type Message = (Call, mpsc::SyncSender<Result>);

pub(super) struct Supervisor {
    sender: Option<mpsc::SyncSender<Message>>,
    worker: Option<JoinHandle<()>>,
}

impl Supervisor {
    pub(super) fn new(root: PathBuf, selection: Option<Selection>) -> io::Result<Self> {
        let root = Workspace::open(root)?;
        let (sender, receiver) = mpsc::sync_channel::<Message>(1);
        let worker = thread::Builder::new()
            .name("harmony-terminal".into())
            .spawn(move || {
                let mut state = State::new(root, selection);
                loop {
                    state.tick();
                    match receiver.recv_timeout(TICK) {
                        Ok((call, reply)) => {
                            let _ = reply.send(state.handle(call));
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })?;
        Ok(Self {
            sender: Some(sender),
            worker: Some(worker),
        })
    }

    pub(super) fn invoke(&self, operation: &str, params: Option<Value>) -> Result {
        let params = params.unwrap_or(Value::Null);
        let call = match operation {
            op if op == EXEC.operation => serde_json::from_value(params).map(Call::Exec),
            op if op == PREPARE.operation => serde_json::from_value(params).map(Call::Prepare),
            op if op == CHECK_PREPARED.operation => {
                serde_json::from_value(params).map(Call::CheckPrepared)
            }
            op if op == EXEC_PREPARED.operation => {
                serde_json::from_value(params).map(Call::ExecPrepared)
            }
            op if op == DISCARD.operation => serde_json::from_value(params).map(Call::Discard),
            op if op == STATUS.operation => serde_json::from_value(params).map(Call::Status),
            op if op == STOP.operation => serde_json::from_value(params).map(Call::Stop),
            _ => serde_json::from_value(params).map(Call::Input),
        }
        .map_err(|_| invalid("Invalid terminal parameters."))?;
        let (send, receive) = mpsc::sync_channel(1);
        let unavailable = || {
            Error::new(
                "terminal_unavailable",
                "Terminal supervisor is not available.",
            )
        };
        self.sender
            .as_ref()
            .ok_or_else(unavailable)?
            .send((call, send))
            .map_err(|_| unavailable())?;
        receive.recv().map_err(|_| unavailable())?
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

type InputResult = (String, Duration, usize, u64, &'static str);

struct State {
    root: Arc<Workspace>,
    snapshot_worker: SnapshotWorker,
    selection: Option<Selection>,
    prefix: String,
    next: u64,
    sessions: BTreeMap<String, Process>,
    prepared: BTreeMap<String, Prepared>,
}

impl State {
    fn new(root: Workspace, selection: Option<Selection>) -> Self {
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

    fn tick(&mut self) {
        for process in self.sessions.values_mut() {
            process.tick();
        }
        self.sessions
            .retain(|_, p| p.finished.is_none_or(|at| at.elapsed() < RETENTION));
    }

    fn handle(&mut self, call: Call) -> Result {
        let mut wait_without_output = false;
        let (id, wait, accepted, before, input_status) = match call {
            Call::Prepare(request) => return self.prepare(request),
            Call::Discard(ticket) => {
                return Ok(json!({"discarded": self.prepared.remove(&ticket.ticket).is_some()}));
            }
            Call::CheckPrepared(ticket) => {
                let review = self.prepared.get(&ticket.ticket).ok_or_else(stale)?;
                harmony_core::permissions::LocalPolicy::load()?
                    .reviewed_terminal_command(&review.command, review.snapshot.is_some())?;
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
                let (id, wait) = self.start(review)?;
                (id, wait, 0, 0, "none")
            }
            Call::Exec(request) => {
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
        let until = if wait_without_output && !can_observe {
            self.sessions.get(&id).ok_or_else(unknown)?.deadline + FOREGROUND_REAP_GRACE
        } else {
            Instant::now() + wait
        };
        loop {
            self.tick();
            let session = self.sessions.get_mut(&id).ok_or_else(unknown)?;
            if session.finished.is_some() || Instant::now() >= until {
                return Ok(if can_observe {
                    session.snapshot(&id, accepted, before, input_status)
                } else {
                    session.redacted_status(&id)
                });
            }
            thread::sleep(TICK.min(until.saturating_duration_since(Instant::now())));
        }
    }

    fn validated(&mut self, request: Exec) -> std::result::Result<Prepared, Error> {
        let wait = wait(request.wait_ms)?;
        let timeout = request.timeout_ms.unwrap_or(120_000);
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
        let (cwd, snapshot) = if let Some(selection) = self.selection.clone() {
            let root = Arc::clone(&self.root);
            let command = request.command.clone();
            let shell = request.shell;
            self.with_isolation_deadline(move || {
                harmony_core::permissions::LocalPolicy::load()?.reviewed_terminal_command(&command, true)?;
                let cwd = Self::resolve_workdir(&root, &workdir, shell)?;
                Self::validate_isolated_reads(&root, &selection)?;
                let snapshot = selection.snapshot(&root).map_err(|_| Error::new(
                    "terminal_isolation_unavailable",
                    "Bubblewrap or the approved file snapshot is unavailable. Terminal did not start.",
                ))?;
                Ok((cwd, Some(snapshot)))
            })?
        } else {
            harmony_core::permissions::LocalPolicy::load()?
                .reviewed_terminal_command(&request.command, false)?;
            (
                Self::resolve_workdir(&self.root, &workdir, request.shell)?,
                None,
            )
        };
        Ok(Prepared {
            command: request.command,
            shell: request.shell,
            cwd,
            snapshot,
            wait,
            timeout: Duration::from_millis(timeout),
            tty: request.tty,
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

    fn with_isolation_deadline<T: Send + 'static>(
        &mut self,
        task: impl FnOnce() -> std::result::Result<T, Error> + Send + 'static,
    ) -> std::result::Result<T, Error> {
        let mut worker = std::mem::take(&mut self.snapshot_worker);
        let outcome = worker.run(SNAPSHOT_TIMEOUT, TICK, move || Ok(task()), || self.tick());
        self.snapshot_worker = worker;
        outcome.map_err(|error| match error.kind() {
            io::ErrorKind::TimedOut => Error::new(
                "terminal_snapshot_timeout",
                "Preparing the isolated file snapshot timed out. Terminal did not start.",
            ),
            io::ErrorKind::WouldBlock => Error::new(
                "terminal_snapshot_busy",
                "The previous file snapshot is still stopping. Terminal did not start.",
            ),
            _ => Error::new(
                "terminal_isolation_unavailable",
                "Bubblewrap or the approved file snapshot is unavailable. Terminal did not start.",
            ),
        })?
    }

    fn prepare(&mut self, request: Exec) -> Result {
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
                harmony_core::permissions::LocalPolicy::load()?
                    .protected_review("terminal.exec", &[&review.command])
            );
            response["isolation"] =
                json!({ "mode": "bubblewrap-v1", "files": snapshot.files().collect::<Vec<_>>() });
        }
        if response.to_string().len() > 60 * 1024 {
            return Err(invalid(
                "The command review exceeds the response size limit.",
            ));
        }
        self.prepared.insert(ticket, review);
        Ok(response)
    }

    fn validate_isolated_reads(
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

    fn start(&mut self, review: Prepared) -> std::result::Result<(String, Duration), Error> {
        let review = if let Some(selection) = self.selection.clone() {
            let root = Arc::clone(&self.root);
            self.with_isolation_deadline(move || {
                harmony_core::permissions::LocalPolicy::load()?
                    .reviewed_terminal_command(&review.command, review.snapshot.is_some())?;
                Self::validate_isolated_reads(&root, &selection)?;
                if !root.still_current(&review.cwd) {
                    return Err(stale());
                }
                Ok(review)
            })?
        } else {
            harmony_core::permissions::LocalPolicy::load()?
                .reviewed_terminal_command(&review.command, false)?;
            if !self.root.still_current(&review.cwd) {
                return Err(stale());
            }
            review
        };
        if self
            .sessions
            .values()
            .filter(|p| p.finished.is_none())
            .count()
            >= MAX_PROCESSES
            || self.sessions.len() >= MAX_RETAINED
        {
            return Err(Error::new(
                "terminal_session_limit",
                "Too many terminal sessions; close a running session or wait for retained results to expire.",
            ));
        }
        let process = Process::spawn(
            &review.command,
            review.shell,
            &review.cwd,
            review.snapshot.as_ref(),
            review.timeout,
            review.tty,
        )
        .map_err(|_| {
            Error::new(
                "terminal_spawn_failed",
                "The local shell or PTY could not be started.",
            )
        })?;
        self.next += 1;
        let id = format!("{}-{}", self.prefix, self.next);
        self.sessions.insert(id.clone(), process);
        Ok((id, review.wait))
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

fn invalid(message: &'static str) -> Error {
    Error::new("invalid_request", message)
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
