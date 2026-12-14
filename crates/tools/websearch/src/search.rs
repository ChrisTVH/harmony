use std::time::{Duration, Instant};

use serde_json::Value;

use crate::{
    ErrorKind, Hit, ProviderId, ProviderInfo, Rest, SearchError, SearchResult, Settings,
    config::Mode, model::Query,
};

const TOTAL_BUDGET: Duration = Duration::from_secs(12);
const ATTEMPT_BUDGET: Duration = Duration::from_secs(5);
const MAX_QUERY_BYTES: usize = 2000;

/// Provider port; production uses the fixed REST endpoints in `Rest`.
pub trait Provider {
    fn search(
        &mut self,
        id: ProviderId,
        query: &str,
        timeout: Duration,
    ) -> Result<Vec<Hit>, SearchError>;
}

pub struct Search<P = Rest> {
    settings: Settings,
    provider: P,
}

impl<P: Provider> Search<P> {
    pub fn new(settings: Settings, provider: P) -> Self {
        Self { settings, provider }
    }

    pub fn providers(&self) -> [ProviderInfo; 2] {
        [
            (ProviderId::Firecrawl, "Firecrawl"),
            (ProviderId::Tinyfish, "TinyFish"),
        ]
        .map(|(id, name)| ProviderInfo {
            id,
            name,
            state: self.settings.state(id),
        })
    }

    pub fn query(&mut self, params: Option<Value>) -> Result<SearchResult, SearchError> {
        self.query_before(params, Instant::now() + TOTAL_BUDGET)
    }

    fn query_before(
        &mut self,
        params: Option<Value>,
        deadline: Instant,
    ) -> Result<SearchResult, SearchError> {
        let params: Query = serde_json::from_value(params.ok_or(ErrorKind::InvalidRequest)?)
            .map_err(|_| ErrorKind::InvalidRequest)?;
        let query = params.query.trim();
        if query.is_empty() || query.len() > MAX_QUERY_BYTES {
            return Err(ErrorKind::InvalidRequest.into());
        }
        harmony_core::permissions::LocalPolicy::load()
            .map_err(|_| ErrorKind::InvalidPermissionPolicy)?
            .reviewed("web.search", &[query])
            .map_err(|_| ErrorKind::PermissionDenied)?;
        let mode = self
            .settings
            .mode
            .as_ref()
            .ok_or(ErrorKind::SearchDisabled)?;
        let explicit = params
            .provider
            .as_deref()
            .map(|id| ProviderId::parse(id).ok_or(ErrorKind::ProviderNotAvailable))
            .transpose()?;
        let (automatic, candidates) = match (explicit, mode) {
            (Some(id), _) => (false, vec![id]),
            (None, Mode::Fixed(id)) => (false, vec![*id]),
            (None, Mode::Auto(order)) => (true, order.clone()),
        };
        if params.reviewed_providers.as_ref().is_some_and(|ids| {
            ids.is_empty() || ids.len() > 2 || (ids.len() == 2 && ids[0] == ids[1])
        }) {
            return Err(ErrorKind::InvalidRequest.into());
        }
        let candidates: Vec<_> = candidates
            .into_iter()
            .filter(|id| self.settings.state(*id) == "available")
            .filter(|id| {
                params
                    .reviewed_providers
                    .as_ref()
                    .is_none_or(|ids| ids.contains(id))
            })
            .collect();
        if params.reviewed_providers.is_some() && candidates.is_empty() {
            return Err(ErrorKind::ProviderNotAvailable.into());
        }
        let mut retry_after_seconds = None;
        if !automatic && candidates.is_empty() {
            return Err(ErrorKind::ProviderNotAvailable.into());
        }
        for id in &candidates {
            let timeout = deadline
                .saturating_duration_since(Instant::now())
                .min(ATTEMPT_BUDGET);
            if timeout.is_zero() {
                return Err(ErrorKind::Timeout.into());
            }
            let result = self.provider.search(*id, query, timeout);
            if Instant::now() >= deadline {
                return Err(ErrorKind::Timeout.into());
            }
            match result {
                Ok(results) => {
                    return Ok(SearchResult {
                        provider: *id,
                        results,
                    });
                }
                Err(error)
                    if automatic
                        && matches!(
                            error.kind,
                            ErrorKind::RateLimited | ErrorKind::QuotaExhausted
                        ) =>
                {
                    if candidates.len() == 1 {
                        retry_after_seconds = error.retry_after_seconds;
                    }
                }
                Err(error) => return Err(error),
            }
        }
        Err(SearchError {
            kind: ErrorKind::ProvidersExhausted,
            retry_after_seconds,
        })
    }
}

#[cfg(test)]
mod tests;
