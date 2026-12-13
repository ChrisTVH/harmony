//! JSONL entry point shared by the production binary and the offline fixture.

mod jsonl;
mod router;

use std::io::{self, BufRead, Write};

use harmony_patch::apply::TrustedWorkspace;
use harmony_websearch::{Provider, Search};

/// Serve sequential JSONL requests using the supplied search implementation.
pub fn serve(
    input: impl BufRead,
    output: impl Write,
    search: Search<impl Provider>,
) -> io::Result<()> {
    serve_with_workspace(input, output, search, None)
}

/// Serve JSONL with optional operator-supplied workspace authorization.
pub fn serve_with_workspace(
    input: impl BufRead,
    output: impl Write,
    search: Search<impl Provider>,
    workspace: Option<TrustedWorkspace>,
) -> io::Result<()> {
    serve_with_tools(
        input,
        output,
        search,
        workspace,
        harmony_terminal::Terminal::default(),
    )
}

/// Serve a single client stream with an optional command supervisor.
pub fn serve_with_tools(
    input: impl BufRead,
    output: impl Write,
    search: Search<impl Provider>,
    workspace: Option<TrustedWorkspace>,
    terminal: harmony_terminal::Terminal,
) -> io::Result<()> {
    jsonl::serve(
        input,
        output,
        router::Router::new(search, workspace, terminal),
    )
}
