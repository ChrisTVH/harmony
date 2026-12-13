use harmony_core::Error;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io,
    path::PathBuf,
    sync::mpsc,
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::{EXEC, process::Process};

const TICK: Duration = Duration::from_millis(10);
const RETENTION: Duration = Duration::from_secs(60);
const MAX_PROCESSES: usize = 8;
const MAX_RETAINED: usize = 32;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Exec {
    command: String,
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

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Action {
    #[default]
    Send,
    Eof,
    Cancel,
}

enum Call {
    Exec(Exec),
    Input(Input),
}

type Result = std::result::Result<Value, Error>;
type Message = (Call, mpsc::SyncSender<Result>);

pub(super) struct Supervisor {
    sender: Option<mpsc::SyncSender<Message>>,
    worker: Option<JoinHandle<()>>,
}

impl Supervisor {
    pub(super) fn new(root: PathBuf) -> io::Result<Self> {
        let (sender, receiver) = mpsc::sync_channel::<Message>(1);
        let worker = thread::Builder::new()
            .name("harmony-terminal".into())
            .spawn(move || {
                let mut state = State::new(root);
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
        let call = if operation == EXEC.operation {
            serde_json::from_value(params).map(Call::Exec)
        } else {
            serde_json::from_value(params).map(Call::Input)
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

struct State {
    root: PathBuf,
    prefix: String,
    next: u64,
    sessions: BTreeMap<String, Process>,
}

impl State {
    fn new(root: PathBuf) -> Self {
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        Self {
            root,
            prefix: format!("{:x}-{epoch:x}", std::process::id()),
            next: 0,
            sessions: BTreeMap::new(),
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
        let (id, wait, written, input_status) = match call {
            Call::Exec(request) => self.start(request)?,
            Call::Input(request) => self.input(request)?,
        };
        let until = Instant::now() + wait;
        loop {
            self.tick();
            let session = self.sessions.get_mut(&id).ok_or_else(unknown)?;
            if session.finished.is_some() || Instant::now() >= until {
                return Ok(session.snapshot(&id, written, input_status));
            }
            thread::sleep(TICK.min(until.saturating_duration_since(Instant::now())));
        }
    }

    fn start(
        &mut self,
        request: Exec,
    ) -> std::result::Result<(String, Duration, usize, &'static str), Error> {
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
        let cwd = self
            .root
            .join(request.workdir.unwrap_or_default())
            .canonicalize()
            .map_err(|_| invalid("Working directory does not exist."))?;
        if !cwd.is_dir() || !cwd.starts_with(&self.root) {
            return Err(invalid(
                "Working directory must be inside the opted-in workspace.",
            ));
        }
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
            &request.command,
            &cwd,
            Duration::from_millis(timeout),
            request.tty,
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
        Ok((id, wait, 0, "none"))
    }

    fn input(
        &mut self,
        request: Input,
    ) -> std::result::Result<(String, Duration, usize, &'static str), Error> {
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
        let (written, input_status) = match request.action {
            Action::Cancel => {
                session.finish("cancelled");
                (0, "none")
            }
            Action::Eof if session.tty => {
                return Err(invalid("EOF by closing stdin is only available for pipes."));
            }
            Action::Eof => {
                session.close_input();
                (0, "closed")
            }
            Action::Send if request.chars.is_empty() => (0, "none"),
            Action::Send => match session.send(request.chars.as_bytes()) {
                Ok(written) => (
                    written,
                    if written == request.chars.len() {
                        "sent"
                    } else {
                        "partial"
                    },
                ),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) =>
                {
                    (0, "would_block")
                }
                Err(e)
                    if e.kind() == io::ErrorKind::BrokenPipe
                        || e.raw_os_error() == Some(libc::EIO) =>
                {
                    (0, "closed")
                }
                Err(_) => {
                    return Err(Error::new(
                        "terminal_input_failed",
                        "Could not write to command input.",
                    ));
                }
            },
        };
        Ok((request.session_id, wait, written, input_status))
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
