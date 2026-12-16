//! Local configuration inspection and initialization.
use std::{ffi::OsString, io, path::PathBuf};
pub(super) fn run(mut args: impl Iterator<Item = OsString>, initialize: bool) -> io::Result<()> {
    if args.next().is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Preferences accepts no arguments.",
        ));
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let (source, preferences, diagnostic) =
        harmony_storage::inspect_preferences(home.as_deref(), initialize);
    serde_json::to_writer(
        io::stdout().lock(),
        &serde_json::json!({
            "source": source, "approvals": preferences.approvals,
            "tools": preferences.tools, "harness": preferences.harness,
            "features": preferences.features, "session_retention": preferences.session_retention,
            "knowledge_retention": preferences.knowledge_retention,
            "projects": preferences.projects, "diagnostic": diagnostic,
        }),
    )
    .map_err(io::Error::other)
}
