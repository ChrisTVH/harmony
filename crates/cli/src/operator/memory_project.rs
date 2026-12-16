//! Verify a launch-bound project identity without opening Memory or sending
//! a path, filesystem identifier, or scope selector through the tool stream.

use serde_json::json;
use std::{ffi::OsString, io};

const BINDING: &str = "HARMONY_MEMORY_PROJECT_BINDING";

fn verified_project() -> Option<String> {
    let project = harmony::memory_project_identity()?;
    (std::env::var(BINDING).ok().as_deref() == Some(&project)).then_some(project)
}

pub(super) fn run(mut args: impl Iterator<Item = OsString>, bind: bool) -> io::Result<()> {
    if args.next().is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Memory project identity accepts no arguments.",
        ));
    }
    if bind {
        return harmony::memory_project_identity()
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "No verified Memory project.")
            })
            .and_then(|id| {
                use io::Write;
                writeln!(io::stdout().lock(), "{id}")
            });
    }
    let response = match verified_project() {
        Some(id) => json!({ "ok": { "project": id } }),
        _ => json!({ "error": "project_unavailable" }),
    };
    serde_json::to_writer(io::stdout().lock(), &response).map_err(io::Error::other)
}

pub(super) fn preferences(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    if args.next().is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Project Memory accepts no arguments.",
        ));
    }
    let Some(project) = verified_project() else {
        return serde_json::to_writer(
            io::stdout().lock(),
            &json!({ "error": "project_unavailable" }),
        )
        .map_err(io::Error::other);
    };
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Memory requires operator HOME.",
            )
        })?;
    harmony_memory::serve_project(
        &home,
        &project,
        || verified_project().as_deref() == Some(&project),
        io::stdin().lock(),
        io::stdout().lock(),
    )
}
