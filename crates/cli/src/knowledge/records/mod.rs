//! Common record request decoding and the three typed wire adapters.
mod notepad;
mod plan;
mod todo;

pub(super) use notepad::notepad;
pub(super) use plan::plan;
pub(super) use todo::todo;

use harmony_core::Error;
use harmony_storage::Revision;
use serde::Deserialize;
use serde_json::Value;

pub(super) fn invalid() -> Error {
    Error::new(
        "knowledge_invalid",
        "Invalid project Knowledge operation or arguments.",
    )
}

fn decode<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, Error> {
    serde_json::from_value(params).map_err(|_| invalid())
}

fn revision(expected: &str) -> Result<Revision, Error> {
    Revision::parse(expected).map_err(|_| invalid())
}

fn page() -> usize {
    10
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Record<D> {
    List {
        after: Option<String>,
        #[serde(default = "page")]
        limit: usize,
    },
    Show {
        id: String,
    },
    Create {
        id: String,
        draft: D,
    },
    Edit {
        id: String,
        draft: D,
        expected: String,
    },
}
