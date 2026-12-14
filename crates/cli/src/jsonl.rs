use std::io::{self, BufRead, Write};

use harmony_core::{Error, Outcome, Response};
use harmony_websearch::Provider;
use serde_json::Value;

use crate::router::Router;

const MAX_LINE_BYTES: usize = 64 * 1024;

pub(crate) fn serve(
    mut input: impl BufRead,
    mut output: impl Write,
    mut router: Router<impl Provider>,
) -> io::Result<()> {
    let mut line = Vec::new();
    while let Some(oversized) = read_frame(&mut input, &mut line)? {
        let response = if oversized {
            router.clear_pending_reviews();
            invalid("JSONL request exceeds 65536 bytes.")
        } else {
            match serde_json::from_slice(&line) {
                Ok(request) => router.dispatch(request),
                Err(_) => {
                    router.clear_pending_reviews();
                    invalid("Expected a JSONL request.")
                }
            }
        };
        write_response(&mut output, response)?;
    }
    Ok(())
}

pub(crate) fn serve_operator(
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

fn write_response(output: &mut impl Write, response: Response<Value>) -> io::Result<()> {
    let mut frame = serde_json::to_vec(&response)?;
    if frame.len() > MAX_LINE_BYTES {
        let mut limited = Response::<Value> {
            id: response.id,
            outcome: Outcome::Error {
                error: Error::new("limit_exceeded", "JSONL response exceeds 65536 bytes."),
            },
        };
        frame = serde_json::to_vec(&limited)?;
        if frame.len() > MAX_LINE_BYTES {
            // A direct client can spend almost the entire request on its ID.
            limited.id = None;
            frame = serde_json::to_vec(&limited)?;
        }
    }
    output.write_all(&frame)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn invalid(message: &'static str) -> Response<Value> {
    Response {
        id: None,
        outcome: Outcome::Error {
            error: Error::new("invalid_request", message),
        },
    }
}

// Retain only one bounded frame. Drain excess bytes through the next LF
// so one malformed request cannot poison the remainder of the stream.
fn read_frame(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<Option<bool>> {
    line.clear();
    let mut oversized = false;
    loop {
        let bytes = input.fill_buf()?;
        if bytes.is_empty() {
            return Ok((oversized || !line.is_empty()).then_some(oversized));
        }
        let newline = bytes.iter().position(|&byte| byte == b'\n');
        let len = newline.unwrap_or(bytes.len());
        if !oversized {
            oversized = len > MAX_LINE_BYTES - line.len();
            if !oversized {
                line.extend_from_slice(&bytes[..len]);
            }
        }
        input.consume(len + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(Some(oversized));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn writes_the_exact_byte_limit_plus_one_lf() {
        let mut response = Response {
            id: Some("boundary".to_owned()),
            outcome: Outcome::Ok { result: json!("") },
        };
        let overhead = serde_json::to_vec(&response).unwrap().len();
        response.outcome = Outcome::Ok {
            result: json!("a".repeat(MAX_LINE_BYTES - overhead)),
        };
        let mut bytes = Vec::new();
        write_response(&mut bytes, response).unwrap();
        assert_eq!(bytes.len(), MAX_LINE_BYTES + 1);
        assert_eq!(bytes.pop(), Some(b'\n'));
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["status"],
            "ok"
        );
    }
}
