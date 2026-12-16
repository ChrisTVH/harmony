//! JSONL entry point shared by the production binary and the offline fixture.

#[cfg(target_os = "linux")]
mod goals;
#[cfg(target_os = "linux")]
mod knowledge;
mod project_scope;
#[cfg(target_os = "linux")]
pub use project_scope::memory_project_identity;
mod protocol;
mod tools;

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
    protocol::tools::serve(
        input,
        output,
        tools::Session::new(search, workspace, terminal),
    )
}

/// One local operator request; these operations are absent from the tool router.
pub fn serve_operator_goals(input: impl BufRead, output: impl Write) -> io::Result<()> {
    protocol::operator::serve(input, output, |request| {
        #[cfg(target_os = "linux")]
        {
            goals::dispatch(request)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = request;
            Err(harmony_core::Error::new(
                "goal_unavailable",
                "Persistent goals require Linux.",
            ))
        }
    })
}

/// Private project process; never registered in the public JSONL tool router.
#[cfg(target_os = "linux")]
pub fn serve_operator_knowledge(input: impl io::Read, output: impl Write) -> io::Result<()> {
    knowledge::serve(input, output)
}

/// One-shot private operator conversation for reviewed Knowledge maintenance.
#[cfg(target_os = "linux")]
pub fn serve_operator_knowledge_maintenance(
    input: impl io::BufRead,
    output: impl io::Write,
) -> io::Result<()> {
    knowledge::serve_maintenance(input, output)
}
