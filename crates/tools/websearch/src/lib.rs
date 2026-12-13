//! Web search policy and provider adapters; independent of the CLI and Pi.

mod config;
mod error;
mod http;
mod model;
mod providers;
mod search;

use harmony_core::Capability;

pub use config::Settings;
pub use error::{ErrorKind, SearchError};
pub use model::{Hit, ProviderId, ProviderInfo, SearchResult};
pub use providers::Rest;
pub use search::{Provider, Search};

const MAX_RESULTS: usize = 8;

pub const PROVIDERS: Capability = Capability {
    operation: "websearch.providers",
    summary: "List web search providers and their local configuration state.",
    permissions: &[],
};
pub const QUERY: Capability = Capability {
    operation: "websearch.query",
    summary: "Search the web using a locally permitted provider.",
    permissions: &["network"],
};
