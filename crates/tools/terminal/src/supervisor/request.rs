//! Deserialize wire requests before they cross the supervisor channel.
use super::invalid;
use crate::isolation::ScratchInput;
use crate::{
    CHECK_PREPARED, DISCARD, EXEC, EXEC_PREPARED, PREPARE, STATUS, STOP, TAKE_STDOUT,
    process::Shell,
};
use harmony_core::Error;
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Exec {
    #[serde(skip)]
    pub(super) external_dir: Option<PathBuf>,
    pub(super) command: String,
    #[serde(default)]
    pub(super) shell: Shell,
    pub(super) workdir: Option<PathBuf>,
    #[serde(default)]
    pub(super) tty: bool,
    pub(super) wait_ms: Option<u64>,
    pub(super) timeout_ms: Option<u64>,
    #[serde(default)]
    pub(super) scratch_inputs: Vec<ScratchInput>,
    #[serde(default)]
    pub(super) network_origins: Option<Vec<String>>,
    #[serde(default)]
    pub(super) capture_stdout: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    pub(super) session_id: String,
    #[serde(default)]
    pub(super) chars: String,
    #[serde(default)]
    pub(super) action: Action,
    pub(super) wait_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Status {
    pub(super) session_id: String,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Action {
    #[default]
    Send,
    Eof,
    Cancel,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ticket {
    pub(super) ticket: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CheckTicket {
    pub(super) ticket: String,
    #[serde(default)]
    pub(super) require_no_fresh_review: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ExecuteTicket {
    pub(super) ticket: String,
    #[serde(default)]
    pub(super) wait_without_output: bool,
    #[serde(default)]
    pub(super) allow_network_once: bool,
    #[serde(default)]
    pub(super) require_no_fresh_review: bool,
}

pub(super) enum Call {
    Exec(Exec),
    Prepare(Exec),
    CheckPrepared(CheckTicket),
    ExecPrepared(ExecuteTicket),
    Discard(Ticket),
    Input(Input),
    Status(Status),
    Stop(Status),
    TakeStdout(Status),
}

pub(super) fn decode(operation: &str, params: Option<Value>) -> Result<Call, Error> {
    let params = params.unwrap_or(Value::Null);
    match operation {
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
        op if op == TAKE_STDOUT.operation => serde_json::from_value(params).map(Call::TakeStdout),
        op if op == STOP.operation => serde_json::from_value(params).map(Call::Stop),
        _ => serde_json::from_value(params).map(Call::Input),
    }
    .map_err(|_| invalid("Invalid terminal parameters."))
}
