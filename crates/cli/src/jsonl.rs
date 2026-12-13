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
            invalid("JSONL request exceeds 65536 bytes.")
        } else {
            match serde_json::from_slice(&line) {
                Ok(request) => router.dispatch(request),
                Err(_) => invalid("Expected a JSONL request."),
            }
        };
        serde_json::to_writer(&mut output, &response)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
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
