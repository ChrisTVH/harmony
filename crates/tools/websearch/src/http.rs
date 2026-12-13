use std::time::{Duration, SystemTime};

use reqwest::{Client, RequestBuilder, StatusCode, header::RETRY_AFTER};
use tokio::runtime::{Builder, Runtime};

use crate::{ErrorKind, SearchError};

pub(crate) const MAX_BODY: usize = 256 * 1024;

pub(crate) struct Http {
    client: Client,
    runtime: Runtime,
}

impl Http {
    pub(crate) fn new() -> Result<Self, SearchError> {
        Self::with_https_only(true)
    }

    pub(crate) fn with_https_only(https_only: bool) -> Result<Self, SearchError> {
        let client = Client::builder()
            .https_only(https_only)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|_| ErrorKind::TransportError)?;
        let runtime = Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| ErrorKind::TransportError)?;
        Ok(Self { client, runtime })
    }

    pub(crate) fn send(
        &self,
        timeout: Duration,
        build: impl FnOnce(&Client) -> RequestBuilder,
    ) -> Result<Vec<u8>, SearchError> {
        self.runtime.block_on(async {
            let mut response = build(&self.client)
                .timeout(timeout)
                .send()
                .await
                .map_err(http_error)?;
            let status = response.status();
            if !status.is_success() {
                return Err(match status.as_u16() {
                    429 => SearchError {
                        kind: ErrorKind::RateLimited,
                        retry_after_seconds: Some(
                            response
                                .headers()
                                .get(RETRY_AFTER)
                                .and_then(|value| {
                                    retry_seconds(value.to_str().ok()?, SystemTime::now())
                                })
                                .unwrap_or(60),
                        ),
                    },
                    402 | 432 => ErrorKind::QuotaExhausted.into(),
                    401 | 403 => ErrorKind::AuthenticationFailed.into(),
                    _ => ErrorKind::TransportError.into(),
                });
            }
            if status != StatusCode::OK
                || response
                    .content_length()
                    .is_some_and(|n| n > MAX_BODY as u64)
            {
                return Err(ErrorKind::InvalidProviderResponse.into());
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(http_error)? {
                if chunk.len() > MAX_BODY - body.len() {
                    return Err(ErrorKind::InvalidProviderResponse.into());
                }
                body.extend_from_slice(&chunk);
            }
            Ok(body)
        })
    }
}

fn http_error(error: reqwest::Error) -> SearchError {
    if error.is_timeout() {
        ErrorKind::Timeout
    } else {
        ErrorKind::TransportError
    }
    .into()
}

fn retry_seconds(value: &str, now: SystemTime) -> Option<u64> {
    let value = value.trim();
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        return value.parse::<u32>().ok().map(u64::from);
    }
    let until = httpdate::parse_http_date(value).ok()?;
    let delay = until.duration_since(now).unwrap_or(Duration::ZERO);
    Some(delay.as_secs() + u64::from(delay.subsec_nanos() != 0))
}

#[cfg(test)]
mod tests;
