//! Private persistence building blocks; callers enforce domain policy before storage.
#![cfg(target_os = "linux")]

#[cfg(feature = "sqlite")]
mod database;
mod error;
mod location;
#[cfg(feature = "preferences")]
mod preferences;

#[cfg(feature = "sqlite")]
pub use database::*;
pub use error::{Error, Result};
pub use location::StoragePaths;
#[cfg(feature = "preferences")]
pub use preferences::{
    ApprovalMode, Preferences, PreferencesSource, initialize_preferences, inspect_preferences,
    load_preferences,
};
