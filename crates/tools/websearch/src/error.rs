use harmony_core::Error;
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    InvalidRequest,
    PermissionDenied,
    InvalidPermissionPolicy,
    ProviderNotAvailable,
    SearchDisabled,
    RateLimited,
    QuotaExhausted,
    AuthenticationFailed,
    CodexSubscriptionRequired,
    CodexRpcError,
    Timeout,
    TransportError,
    InvalidProviderResponse,
    ProvidersExhausted,
}

impl ErrorKind {
    pub const fn public_error(self) -> (&'static str, &'static str) {
        match self {
            Self::PermissionDenied => (
                "permission_denied",
                "Web search blocked by the local permission policy.",
            ),
            Self::InvalidPermissionPolicy => (
                "invalid_permission_policy",
                "Invalid local permission policy.",
            ),
            Self::InvalidRequest => (
                "invalid_request",
                "Expected a non-empty search query of at most 2000 UTF-8 bytes and valid optional provider selection.",
            ),
            Self::ProviderNotAvailable => (
                "provider_not_available",
                "The requested search provider is not available under local policy.",
            ),
            Self::SearchDisabled => ("search_disabled", "Web search is disabled by local policy."),
            Self::RateLimited => ("rate_limited", "The search provider is rate limited."),
            Self::QuotaExhausted => ("quota_exhausted", "The search provider quota is exhausted."),
            Self::AuthenticationFailed => (
                "authentication_failed",
                "The search provider rejected authentication.",
            ),
            Self::CodexSubscriptionRequired => (
                "codex_subscription_required",
                "Sign in to local Codex using a supported paid ChatGPT plan. API-key and free accounts are not used.",
            ),
            Self::CodexRpcError => (
                "codex_rpc_error",
                "The local Codex app server could not complete the account check.",
            ),
            Self::Timeout => ("timeout", "Web search exceeded its time budget."),
            Self::TransportError => ("transport_error", "The search provider request failed."),
            Self::InvalidProviderResponse => (
                "invalid_provider_response",
                "The search provider returned invalid data.",
            ),
            Self::ProvidersExhausted => (
                "providers_exhausted",
                "No eligible search provider remains. Check websearch.providers before retrying.",
            ),
        }
    }
}

#[derive(Debug)]
pub struct SearchError {
    pub kind: ErrorKind,
    pub retry_after_seconds: Option<u64>,
}

impl From<ErrorKind> for SearchError {
    fn from(kind: ErrorKind) -> Self {
        Self {
            kind,
            retry_after_seconds: None,
        }
    }
}

impl From<SearchError> for Error {
    fn from(failure: SearchError) -> Self {
        let (code, message) = failure.kind.public_error();
        Self {
            code,
            message,
            data: failure
                .retry_after_seconds
                .map(|seconds| json!({"retry_after_seconds": seconds})),
        }
    }
}
