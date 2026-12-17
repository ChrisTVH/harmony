use std::os::unix::fs::MetadataExt;

use harmony_core::{Error, permissions::SecondaryLimits};
use serde::Deserialize;
use serde_json::{Value, json};

const LIMIT: usize = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    path: String,
    agent: String,
    #[serde(default)]
    bind_identity: bool,
    #[serde(default, deserialize_with = "present_limits")]
    secondary: Option<SecondaryLimits>,
}

fn present_limits<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<Option<SecondaryLimits>, D::Error> {
    SecondaryLimits::deserialize(de).map(Some)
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
    let source =
        super::filesystem::open_delegated(&params.path, &params.agent, params.secondary.as_ref())?;
    let metadata = if params.bind_identity {
        Some(
            source
                .metadata()
                .map_err(|_| super::filesystem::open_file_error())?,
        )
    } else {
        None
    };
    let input = harmony_generic::io::read_bounded(source, LIMIT)
        .map_err(|_| super::filesystem::open_file_error())?;
    if input.exceeded {
        return Err(Error::new(
            "limit_exceeded",
            "A delegated text snapshot is limited to 4096 bytes.",
        ));
    }
    if input.bytes.contains(&0) || input.bytes.starts_with(b"%PDF-") {
        return Err(Error::new(
            "unsupported_type",
            "Only plain UTF-8 text can be delegated.",
        ));
    }
    let text = String::from_utf8(input.bytes).map_err(|_| {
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
