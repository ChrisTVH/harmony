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

/// Bounded private connection for one-shot, stateful operator reviews.
#[cfg(target_os = "linux")]
pub(crate) fn serve_review<S>(
    mut input: impl BufRead,
    mut output: impl Write,
    mut state: S,
    mut dispatch: impl FnMut(&mut S, harmony_core::Request) -> Result<Value, Error>,
    reset: impl Fn(&mut S),
) -> io::Result<()> {
    let mut line = Vec::new();
    while let Some(oversized) = read_frame(&mut input, &mut line)? {
        let parsed = (!oversized)
            .then(|| serde_json::from_slice::<harmony_core::Request>(&line).ok())
            .flatten();
        let response = match parsed {
            Some(request)
                if request.id.len() <= 256 && request.version == harmony_core::PROTOCOL_VERSION =>
            {
                let id = Some(request.id.clone());
                let outcome = match dispatch(&mut state, request) {
                    Ok(result) => Outcome::Ok { result },
                    Err(error) => {
                        reset(&mut state);
                        Outcome::Error { error }
                    }
                };
                Response { id, outcome }
            }
            _ => {
                reset(&mut state);
                invalid("Invalid operator review request.")
            }
        };
        write_response(&mut output, response)?;
    }
    Ok(())
}
