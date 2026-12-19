//! Connection-local channel and worker lifetime.
mod request;
mod state;

use crate::{isolation::Selection, workdir::Workspace};
use harmony_core::Error;
use request::Call;
use serde_json::Value;
use state::State;
use std::{
    io,
    path::PathBuf,
    sync::mpsc,
    thread::{self, JoinHandle},
    time::Duration,
};

const SHUTDOWN_GRACE: Duration = Duration::from_millis(250);
const TICK: Duration = Duration::from_millis(10);

type Result = std::result::Result<Value, Error>;
enum Message {
    Request(Call, mpsc::SyncSender<Result>),
    Shutdown {
        signalled: mpsc::SyncSender<()>,
        done: mpsc::SyncSender<()>,
    },
}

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
                        Ok(Message::Request(call, reply)) => {
                            let _ = reply.send(state.handle(call));
                        }
                        Ok(Message::Shutdown { signalled, done }) => {
                            state.cancel_all();
                            let _ = signalled.send(());
                            drop(state);
                            let _ = done.send(());
                            return;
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
        self.dispatch(request::decode(operation, params)?)
    }

    pub(super) fn prepare_external(
        &self,
        command: &str,
        external_dir: PathBuf,
        inputs: Vec<(String, String)>,
    ) -> Result {
        self.dispatch(Call::Prepare(request::Exec {
            external_dir: Some(external_dir),
            command: command.to_owned(),
            shell: crate::process::Shell::default(),
            workdir: None,
            tty: false,
            wait_ms: Some(1_000),
            timeout_ms: Some(4_000),
            network_origins: None,
            scratch_inputs: inputs
                .into_iter()
                .map(|(path, text)| crate::isolation::ScratchInput { path, text })
                .collect(),
            capture_stdout: false,
        }))
    }

    fn dispatch(&self, call: Call) -> Result {
        let (send, receive) = mpsc::sync_channel(1);
        let unavailable = || {
            Error::new(
                "terminal_unavailable",
                "Terminal supervisor is not available.",
            )
        };
        let starts_command = matches!(call, Call::Exec(_) | Call::ExecPrepared(_));
        self.sender
            .as_ref()
            .ok_or_else(unavailable)?
            .send(Message::Request(call, send))
            .map_err(|_| unavailable())?;
        // Once queued, a missing reply no longer proves the process never ran.
        receive.recv().map_err(|_| {
            if starts_command {
                unknown_result()
            } else {
                unavailable()
            }
        })?
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        let (Some(sender), Some(worker)) = (self.sender.take(), self.worker.take()) else {
            return;
        };
        let (signalled, confirmed) = mpsc::sync_channel(1);
        let (done, stopped) = mpsc::sync_channel(1);
        // Wait for the worker to signal every group before the caller can exit.
        // Only the subsequent reap is bounded on the caller's side.
        if sender.send(Message::Shutdown { signalled, done }).is_err()
            || confirmed.recv().is_err()
            || stopped.recv_timeout(SHUTDOWN_GRACE).is_ok()
        {
            let _ = worker.join();
        }
    }
}

fn invalid(message: &'static str) -> Error {
    Error::new("invalid_request", message)
}

fn unknown_result() -> Error {
    Error::new(
        "terminal_result_unknown",
        "Terminal did not confirm the command outcome. Do not retry automatically.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_reply_is_not_a_failure_to_send() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let supervisor = Supervisor {
            sender: Some(sender),
            worker: None,
        };
        let listener = thread::spawn(move || drop(receiver.recv().unwrap()));
        let invoke = || {
            supervisor.invoke(
                crate::EXEC_PREPARED.operation,
                Some(serde_json::json!({"ticket":"fixture"})),
            )
        };
        assert_eq!(invoke().unwrap_err().code, "terminal_result_unknown");
        listener.join().unwrap();
        assert_eq!(invoke().unwrap_err().code, "terminal_unavailable");
    }
}
