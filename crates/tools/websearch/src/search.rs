use std::time::{Duration, Instant};

use serde_json::Value;

use crate::{
    ErrorKind, Hit, ProviderId, ProviderInfo, Rest, SearchError, SearchResult, Settings,
    config::Mode, model::Query,
};

const TOTAL_BUDGET: Duration = Duration::from_secs(12);
const CODEX_BUDGET: Duration = Duration::from_secs(45);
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

    pub fn providers(&self) -> [ProviderInfo; ProviderId::ALL.len()] {
        ProviderId::ALL.map(|id| ProviderInfo {
            id,
            name: id.name(),
            state: self.settings.state(id),
        })
    }

    pub fn query(&mut self, params: Option<Value>) -> Result<SearchResult, SearchError> {
        let budget = if self.settings.state(ProviderId::Codex) == "available" {
            TOTAL_BUDGET + CODEX_BUDGET
        } else {
            TOTAL_BUDGET
        };
        self.query_before(params, Instant::now() + budget)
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
        if explicit == Some(ProviderId::Codex) && matches!(mode, Mode::Auto(_)) {
            return Err(ErrorKind::ProviderNotAvailable.into());
        }
        let (automatic, candidates) = match (explicit, mode) {
            (Some(id), _) => (false, vec![id]),
            (None, Mode::Fixed(id)) => (false, vec![*id]),
            (None, Mode::Auto(order)) => (true, order.clone()),
        };
        if params.reviewed_providers.as_ref().is_some_and(|ids| {
            ids.is_empty()
                || ids.len() > ProviderId::ALL.len()
                || ids.iter().enumerate().any(|(i, id)| ids[..i].contains(id))
        }) {
            return Err(ErrorKind::InvalidRequest.into());
        }
        let candidates: Vec<_> = candidates
            .into_iter()
            .filter(|id| self.settings.state(*id) == "available")
            .collect();
        // A partial review still permits direct dispatch, but cannot certify
        // that every eligible direct provider has exhausted its quota.
        let covers_direct = params.reviewed_providers.as_ref().is_some_and(|reviewed| {
            candidates
                .iter()
                .all(|id| *id == ProviderId::Codex || reviewed.contains(id))
        });
        let candidates: Vec<_> = candidates
            .into_iter()
            .filter(|id| *id != ProviderId::Codex || covers_direct)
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
        let direct_deadline = deadline.min(Instant::now() + TOTAL_BUDGET);
        let mut direct_attempts = 0;
        let mut only_quota = true;
        for id in &candidates {
            let is_codex = *id == ProviderId::Codex;
            if is_codex && automatic && (direct_attempts == 0 || !only_quota) {
                break;
            }
            let (attempt_deadline, limit) = if is_codex {
                (deadline, CODEX_BUDGET)
            } else {
                (direct_deadline, ATTEMPT_BUDGET)
            };
            let timeout = attempt_deadline
                .saturating_duration_since(Instant::now())
                .min(limit);
            if timeout.is_zero() {
                return Err(ErrorKind::Timeout.into());
            }
            let result = self.provider.search(*id, query, timeout);
            if Instant::now() >= attempt_deadline {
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
                        && !is_codex
                        && matches!(
                            error.kind,
                            ErrorKind::RateLimited | ErrorKind::QuotaExhausted
                        ) =>
                {
                    only_quota &= error.kind == ErrorKind::QuotaExhausted;
                    // Codex is last and cannot receive a rate-limited query.
                    // A single direct provider's wait still applies in that case.
                    direct_attempts += 1;
                    retry_after_seconds = if direct_attempts == 1 {
                        error.retry_after_seconds
                    } else {
                        None
                    };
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
