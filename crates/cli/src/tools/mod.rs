//! Per-connection tool state and pending reviews.
mod dispatch;
#[cfg(target_os = "linux")]
mod external_pilot;
mod permissions;
mod registry;

use crate::project_scope::project_read_scope;
use harmony_core::Error;
use harmony_patch::apply::TrustedWorkspace;
use harmony_websearch::{Provider, Search};
use serde_json::Value;

pub(crate) struct Session<P> {
    search: Search<P>,
    workspace: Option<TrustedWorkspace>,
    terminal: harmony_terminal::Terminal,
    reader: harmony_read::Reader,
    #[cfg(target_os = "linux")]
    external: harmony_read::external::ExternalReviews,
    #[cfg(target_os = "linux")]
    external_pilot: external_pilot::ExternalPilot,
    listings: harmony_discovery::ListReviews,
    fetcher: harmony_webfetch::Fetcher,
}

impl<P: Provider> Session<P> {
    pub(crate) fn new(
        search: Search<P>,
        workspace: Option<TrustedWorkspace>,
        terminal: harmony_terminal::Terminal,
    ) -> Self {
        Self {
            search,
            workspace,
            terminal,
            reader: harmony_read::Reader::default(),
            #[cfg(target_os = "linux")]
            external: harmony_read::external::ExternalReviews::default(),
            #[cfg(target_os = "linux")]
            external_pilot: external_pilot::ExternalPilot::default(),
            listings: harmony_discovery::ListReviews::default(),
            fetcher: harmony_webfetch::Fetcher::default(),
        }
    }

    pub(crate) fn clear_pending_reviews(&mut self) {
        self.listings.clear();
        #[cfg(target_os = "linux")]
        {
            self.external.clear();
            self.external_pilot.clear();
        }
    }

    fn external_text(&mut self, params: Option<Value>, read: bool) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            let (project, _) = project_read_scope().ok_or_else(|| {
                Error::new(
                    "workspace_required",
                    "An explicit project is required for external reads.",
                )
            })?;
            if read {
                self.external.read(&project, params)
            } else {
                self.external.prepare(&project, params)
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (params, read);
            Err(Error::new(
                "read_unavailable",
                "External reads require Linux.",
            ))
        }
    }
}
