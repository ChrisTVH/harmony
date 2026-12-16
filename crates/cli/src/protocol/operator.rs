//! Single bounded private JSONL request; native brokers keep their own formats.
use super::frame::{invalid, read_frame, write_response};
use harmony_core::{Error, Outcome, Response};
use serde_json::Value;
use std::io::{self, BufRead, Write};
pub(crate) fn serve(
    mut input: impl BufRead,
    mut output: impl Write,
    dispatch: impl FnOnce(harmony_core::Request) -> Result<Value, Error>,
) -> io::Result<()> {
    let mut line = Vec::new();
    let response = match read_frame(&mut input, &mut line)? {
        Some(false) => match serde_json::from_slice::<harmony_core::Request>(&line) {
            Ok(request)
                if request.id.len() <= 256 && request.version == harmony_core::PROTOCOL_VERSION =>
            {
                let id = Some(request.id.clone());
                let outcome = match dispatch(request) {
                    Ok(result) => Outcome::Ok { result },
                    Err(error) => Outcome::Error { error },
                };
                Response { id, outcome }
            }
            _ => invalid("Invalid operator request."),
        },
        _ => invalid("Expected one bounded operator request."),
    };
    write_response(&mut output, response)
}
