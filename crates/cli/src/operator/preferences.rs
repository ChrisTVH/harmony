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
        &snapshot(source, preferences, diagnostic),
    )
    .map_err(io::Error::other)
}

fn snapshot(
    source: harmony_storage::PreferencesSource,
    preferences: harmony_storage::Preferences,
    diagnostic: Option<harmony_storage::PreferenceDiagnostic>,
) -> serde_json::Value {
    serde_json::json!({
        "source": source, "approvals": preferences.approvals,
        "tools": preferences.tools, "harness": preferences.harness,
        "features": preferences.features, "session_retention": preferences.session_retention,
        "knowledge_retention": preferences.knowledge_retention,
        "projects": preferences.projects, "diagnostic": diagnostic,
    })
}

#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum EditRequest {
    Inspect,
    Save {
        revision: String,
        field: String,
        value: harmony_storage::PreferenceValue,
    },
}

pub(super) fn edit(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    use std::io::Read;
    if args.next().is_some() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let mut bytes = Vec::new();
    io::stdin().lock().take(4097).read_to_end(&mut bytes)?;
    if bytes.len() > 4096 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let request: EditRequest = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
    let output = match request {
        EditRequest::Inspect => match harmony_storage::editable_preferences(&home) {
            Ok((revision, preferences)) => serde_json::json!({
                "ok": true, "revision": revision, "snapshot": snapshot(
                    harmony_storage::PreferencesSource::File, preferences, None),
            }),
            Err(diagnostic) => serde_json::json!({ "ok": false, "diagnostic": diagnostic }),
        },
        EditRequest::Save {
            revision,
            field,
            value,
        } => match harmony_storage::edit_preferences(&home, &revision, &field, value) {
            Ok(()) => serde_json::json!({ "ok": true }),
            Err(diagnostic) => serde_json::json!({ "ok": false, "diagnostic": diagnostic }),
        },
    };
    serde_json::to_writer(io::stdout().lock(), &output).map_err(io::Error::other)
}
