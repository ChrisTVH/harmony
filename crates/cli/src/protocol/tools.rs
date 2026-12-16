//! Persistent tool stream. Invalid frames notify the owning tool session.
use super::frame::{invalid, read_frame, write_response};
use crate::tools::Session;
use harmony_websearch::Provider;
use std::io::{self, BufRead, Write};
pub(crate) fn serve(
    mut input: impl BufRead,
    mut output: impl Write,
    mut router: Session<impl Provider>,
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
