mod firecrawl;
mod tinyfish;

use std::time::{Duration, Instant};

use reqwest::{Url, header::HeaderValue};

use crate::{ErrorKind, Hit, Provider, ProviderId, SearchError, http::Http};

#[derive(Default)]
pub struct Rest {
    http: Option<Http>,
    tinyfish_key: Option<HeaderValue>,
}

impl Rest {
    pub(crate) fn with_tinyfish_key(key: Option<&str>) -> Self {
        let tinyfish_key = key
            .filter(|key| !key.is_empty() && key.bytes().all(|b| b.is_ascii_graphic()))
            .and_then(|key| HeaderValue::from_str(key).ok())
            .map(|mut header| {
                header.set_sensitive(true);
                header
            });
        Self {
            http: None,
            tinyfish_key,
        }
    }

    pub(crate) fn tinyfish_configured(&self) -> bool {
        self.tinyfish_key.is_some()
    }
}

impl Provider for Rest {
    fn search(
        &mut self,
        id: ProviderId,
        query: &str,
        timeout: Duration,
    ) -> Result<Vec<Hit>, SearchError> {
        let started = Instant::now();
        if self.http.is_none() {
            self.http = Some(Http::new()?);
        }
        let http = self.http.as_ref().ok_or(ErrorKind::TransportError)?;
        let timeout = timeout.saturating_sub(started.elapsed());
        if timeout.is_zero() {
            return Err(ErrorKind::Timeout.into());
        }
        match id {
            ProviderId::Firecrawl => firecrawl::search(http, query, timeout),
            ProviderId::Tinyfish => tinyfish::search(
                http,
                self.tinyfish_key
                    .as_ref()
                    .ok_or(ErrorKind::ProviderNotAvailable)?,
                query,
                timeout,
            ),
        }
    }
}

fn hit(url: &str, title: Option<String>, snippet: Option<String>) -> Result<Hit, SearchError> {
    let invalid = ErrorKind::InvalidProviderResponse;
    if url.len() > 2048 || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid.into());
    }
    let url = Url::parse(url).map_err(|_| invalid)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 2048
    {
        return Err(invalid.into());
    }
    Ok(Hit {
        url: url.into(),
        title: clean(title, 256),
        snippet: clean(snippet, 768),
        published_at: None,
    })
}

fn clean(value: Option<String>, max_bytes: usize) -> Option<String> {
    let value = value?;
    let mut text = String::new();
    for ch in value.trim().chars() {
        let ch = if ch.is_control() { ' ' } else { ch };
        if text.len() + ch.len_utf8() > max_bytes {
            break;
        }
        text.push(ch);
    }
    (!text.trim_end().is_empty()).then(|| text.trim_end().to_owned())
}
