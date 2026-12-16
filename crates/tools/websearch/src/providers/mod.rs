#[cfg(target_os = "linux")]
mod codex;
mod firecrawl;
mod keyed;
mod tinyfish;

use std::time::{Duration, Instant};

use reqwest::{Url, header::HeaderValue};

use crate::{ErrorKind, Hit, Provider, ProviderId, SearchError, http::Http};

#[derive(Default)]
pub struct Rest {
    http: Option<Http>,
    keys: [Option<HeaderValue>; ProviderId::ALL.len()],
    #[cfg(target_os = "linux")]
    codex: Option<codex::Codex>,
}

impl Rest {
    fn index(id: ProviderId) -> usize {
        ProviderId::ALL
            .iter()
            .position(|entry| *entry == id)
            .expect("known provider")
    }

    pub(crate) fn set_key(&mut self, id: ProviderId, key: Option<&str>) {
        self.keys[Self::index(id)] =
            key.and_then(|key| HeaderValue::from_str(key).ok())
                .map(|mut header| {
                    header.set_sensitive(true);
                    header
                });
    }

    pub(crate) fn configured(&self, id: ProviderId) -> bool {
        if id == ProviderId::Codex {
            #[cfg(target_os = "linux")]
            return self.codex.is_some();
            #[cfg(not(target_os = "linux"))]
            return false;
        }
        self.keys[Self::index(id)].is_some()
    }

    pub(crate) fn enable_codex(&mut self) {
        #[cfg(target_os = "linux")]
        {
            self.codex = codex::Codex::from_environment();
        }
    }
}

impl Provider for Rest {
    fn search(
        &mut self,
        id: ProviderId,
        query: &str,
        timeout: Duration,
    ) -> Result<Vec<Hit>, SearchError> {
        let secrets: Vec<_> = self
            .keys
            .iter()
            .flatten()
            .filter_map(|key| key.to_str().ok())
            .collect();
        reject_reflections(&secrets, [Some(query)])?;
        if id == ProviderId::Codex {
            #[cfg(target_os = "linux")]
            return self
                .codex
                .as_ref()
                .ok_or(ErrorKind::ProviderNotAvailable)?
                .search(query, timeout, &secrets);
            #[cfg(not(target_os = "linux"))]
            return Err(ErrorKind::ProviderNotAvailable.into());
        }
        let started = Instant::now();
        if self.http.is_none() {
            self.http = Some(Http::new()?);
        }
        let http = self.http.as_ref().ok_or(ErrorKind::TransportError)?;
        let timeout = timeout.saturating_sub(started.elapsed());
        if timeout.is_zero() {
            return Err(ErrorKind::Timeout.into());
        }
        let key = self.keys[Self::index(id)].as_ref();
        let hits = match id {
            ProviderId::Firecrawl => firecrawl::search(http, key, &secrets, query, timeout),
            ProviderId::Tinyfish => tinyfish::search(
                http,
                key.ok_or(ErrorKind::ProviderNotAvailable)?,
                query,
                timeout,
            ),
            _ => keyed::search(
                http,
                id,
                key.ok_or(ErrorKind::ProviderNotAvailable)?,
                &secrets,
                query,
                timeout,
            ),
        }?;
        for hit in &hits {
            reject_reflections(
                &secrets,
                [
                    Some(&hit.url),
                    hit.title.as_deref(),
                    hit.snippet.as_deref(),
                    hit.published_at.as_deref(),
                ],
            )?;
        }
        Ok(hits)
    }
}

fn reject_reflections<const N: usize>(
    secrets: &[&str],
    values: [Option<&str>; N],
) -> Result<(), SearchError> {
    if values
        .into_iter()
        .flatten()
        .any(|value| secrets.iter().any(|key| value.contains(key)))
    {
        return Err(ErrorKind::InvalidProviderResponse.into());
    }
    Ok(())
}

fn bearer(key: &HeaderValue) -> Result<HeaderValue, SearchError> {
    let text = key.to_str().map_err(|_| ErrorKind::AuthenticationFailed)?;
    let mut header = HeaderValue::from_str(&format!("Bearer {text}"))
        .map_err(|_| ErrorKind::AuthenticationFailed)?;
    header.set_sensitive(true);
    Ok(header)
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
