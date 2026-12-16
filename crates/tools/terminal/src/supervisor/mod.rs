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
        let call = request::decode(operation, params)?;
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
