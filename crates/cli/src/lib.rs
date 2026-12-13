//! JSONL entry point shared by the production binary and the offline fixture.

mod jsonl;
mod router;

use std::io::{self, BufRead, Write};

use harmony_websearch::{Provider, Search};

/// Serve sequential JSONL requests using the supplied search implementation.
pub fn serve(
    input: impl BufRead,
    output: impl Write,
    search: Search<impl Provider>,
) -> io::Result<()> {
    jsonl::serve(input, output, router::Router::new(search))
}
