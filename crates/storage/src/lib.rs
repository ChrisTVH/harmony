//! Private persistence building blocks; callers enforce domain policy before storage.
#![cfg(target_os = "linux")]

#[cfg(feature = "sqlite")]
mod engine;
mod error;
#[cfg(feature = "sqlite")]
mod knowledge;
mod location;
#[cfg(feature = "sqlite")]
mod memory;
#[cfg(feature = "preferences")]
mod preferences;
#[cfg(feature = "preferences")]
mod websearch_credentials;

#[cfg(feature = "sqlite")]
pub use engine::{
    records::{
        IndexEntry, Key, MAX_KEY_BYTES, MAX_PAGE_SIZE, MAX_VALUE_BYTES, Record, Records, Revision,
    },
    search::{SearchHit, SearchQuery, verify_fts5},
};
pub use error::{Error, Result};
#[cfg(feature = "sqlite")]
pub use knowledge::{
    ActiveArchiveHeader, ArchivedDetails, ArchivedEntry, LifecycleFact, LinkedTask,
    ProjectKnowledge,
};
pub use location::StoragePaths;
#[cfg(feature = "sqlite")]
pub use memory::{MemoryStore, ProjectMemoryStore, search_ephemeral};
#[cfg(feature = "preferences")]
pub use preferences::{
    ApprovalMode, KnowledgeRetention, PreferenceDiagnostic, PreferenceValue, Preferences,
    PreferencesSource, edit_preferences, editable_preferences, initialize_preferences,
    inspect_preferences, load_preferences,
};

#[cfg(feature = "preferences")]
pub use websearch_credentials::{WebSearchKeys, initialize_websearch_keys, load_websearch_keys};
