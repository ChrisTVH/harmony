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

/// Private one-shot Patch operation; no snapshot state enters tool responses.
#[cfg(target_os = "linux")]
pub fn serve_operator_patch_snapshots(
    input: impl BufRead,
    output: impl Write,
    workspace: Option<TrustedWorkspace>,
    home: &std::path::Path,
) -> io::Result<()> {
    protocol::operator::serve(input, output, |request| {
        let workspace = workspace
            .as_ref()
            .filter(|workspace| {
                project_scope::project_read_scope().is_some()
                    && project_scope::project_read_allowed("apply_patch", Some(workspace.root()))
            })
            .ok_or_else(|| {
                harmony_core::Error::new(
                    "permission_denied",
                    "Patch snapshots require the original trusted project.",
                )
            })?;
        if !harmony_core::permissions::LocalPolicy::load_workspace(Some(workspace.root()))?
            .is_named()
        {
            return Err(harmony_core::Error::new(
                "permission_denied",
                "Patch snapshots require a named Harmony policy.",
            ));
        }
        harmony_patch::apply::operator_snapshots(
            workspace,
            home,
            &request.operation,
            request.params,
        )
    })
}

/// Private operator stream. No model-facing operation can dispatch this route.
#[cfg(target_os = "linux")]
pub fn serve_operator_external_raster(input: impl BufRead, output: impl Write) -> io::Result<()> {
    use harmony_core::Error;
    use harmony_read::external::ExternalRasterReviews;
    protocol::operator::serve_review(
        input,
        output,
        ExternalRasterReviews::default(),
        |reviews, request| {
            if request.operation != "attachment.external_raster" {
                return Err(Error::new(
                    "invalid_request",
                    "Expected the external raster review operation.",
                ));
            }
            let (project, _) = project_scope::project_read_scope().ok_or_else(|| {
                Error::new(
                    "workspace_required",
                    "An explicit project is required for external attachments.",
                )
            })?;
            reviews.request(&project, request.params)
        },
        ExternalRasterReviews::clear,
    )
}
