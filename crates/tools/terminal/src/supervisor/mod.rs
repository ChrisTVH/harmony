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

const TICK: Duration = Duration::from_millis(10);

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

fn invalid(message: &'static str) -> Error {
    Error::new("invalid_request", message)
}
