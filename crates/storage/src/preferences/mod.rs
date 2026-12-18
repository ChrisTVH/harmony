//! Operator-owned TOML preferences, independent of SQLite.
mod diagnostic;
mod edit;
pub(crate) mod file;
mod schema;

use std::path::Path;

pub use diagnostic::PreferenceDiagnostic;
pub use edit::{PreferenceValue, edit_preferences, editable_preferences};
use file::{create_default, preferences_directory, read_file};
use schema::invalid_preferences;
pub use schema::{ApprovalMode, KnowledgeRetention, Preferences, PreferencesSource};

pub fn load_preferences(home: Option<&Path>) -> (PreferencesSource, Preferences) {
    let (source, prefs, _) = inspect_preferences(home, false);
    (source, prefs)
}

pub fn initialize_preferences(home: Option<&Path>) -> (PreferencesSource, Preferences) {
    let (source, prefs, _) = inspect_preferences(home, true);
    (source, prefs)
}

pub fn inspect_preferences(
    home: Option<&Path>,
    initialize: bool,
) -> (PreferencesSource, Preferences, Option<PreferenceDiagnostic>) {
    let result = (|| {
        let home = home
            .filter(|path| path.is_absolute())
            .ok_or_else(|| PreferenceDiagnostic::code("unsafe_location"))?;
        let Some(directory) = preferences_directory(home, initialize)? else {
            return Ok(None);
        };
        let preferences = read_file(&directory)?;
        if preferences.is_some() || !initialize {
            return Ok(preferences);
        }
        create_default(&directory)?;
        read_file(&directory)?
            .ok_or_else(|| PreferenceDiagnostic::code("io"))
            .map(Some)
    })();
    match result {
        Ok(Some(value)) => (PreferencesSource::File, value, None),
        Ok(None) => (PreferencesSource::Defaults, Preferences::default(), None),
        Err(diagnostic) => {
            let (source, prefs) = invalid_preferences();
            (source, prefs, Some(diagnostic))
        }
    }
}
