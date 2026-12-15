use std::{io::Read, os::unix::fs::MetadataExt};

use harmony_core::Error;
use serde::Deserialize;
use serde_json::{Value, json};

const LIMIT: u64 = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    path: String,
    agent: String,
    #[serde(default)]
    bind_identity: bool,
}

pub(super) fn read(input: Option<Value>) -> Result<Value, Error> {
    let invalid = || {
        Error::new(
            "invalid_request",
            "Expected an agent ID and one relative text file.",
        )
    };
    let params: Input =
        serde_json::from_value(input.ok_or_else(invalid)?).map_err(|_| invalid())?;
    if params.agent.is_empty()
        || params.agent.len() > 48
        || !params
            .agent
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
    {
        return Err(invalid());
    }
    let source = super::filesystem::open_delegated(&params.path, &params.agent)?;
    let metadata = if params.bind_identity {
        Some(
            source
                .metadata()
                .map_err(|_| super::filesystem::open_file_error())?,
        )
    } else {
        None
    };
    let mut data = Vec::new();
    source
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .map_err(|_| super::filesystem::open_file_error())?;
    if data.len() as u64 > LIMIT {
        return Err(Error::new(
            "limit_exceeded",
            "A delegated text snapshot is limited to 4096 bytes.",
        ));
    }
    if data.contains(&0) || data.starts_with(b"%PDF-") {
        return Err(Error::new(
            "unsupported_type",
            "Only plain UTF-8 text can be delegated.",
        ));
    }
    let text = String::from_utf8(data).map_err(|_| {
        Error::new(
            "unsupported_type",
            "Only plain UTF-8 text can be delegated.",
        )
    })?;
    match metadata {
        Some(metadata) => Ok(json!({
            "path": params.path,
            "text": text,
            "identity": [metadata.dev().to_string(), metadata.ino().to_string()]
        })),
        None => Ok(json!({"path": params.path, "text": text})),
    }
}
