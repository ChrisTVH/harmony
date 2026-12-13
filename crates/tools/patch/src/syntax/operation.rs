//! Bridge Harmony's operation schema and error envelope to syntax inspection.

use harmony_core::{Capability, Error};
use serde::Deserialize;
use serde_json::{Value, json};

use super::inspection::{SyntaxError, SyntaxReport, inspect};

pub const CAPABILITY: Capability = Capability {
    operation: "patch.check_syntax",
    summary: "Check patch grammar without opening or changing files.",
    permissions: &[],
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    patch_text: String,
}

pub fn check(params: Option<Value>) -> Result<SyntaxReport, Error> {
    let params: Params = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Expected a single patchText string."))?;
    inspect(&params.patch_text).map_err(|error| match error {
        SyntaxError::Invalid { line, message } => Error {
            code: "invalid_patch",
            message,
            data: Some(json!({"line": line})),
        },
        SyntaxError::TooManyOperations => {
            Error::new("limit_exceeded", "Patch exceeds 128 file operations.")
        }
    })
}
