//! Fixed first-party REST adapters. Credentials are carried only in HTTP headers.
use std::time::Duration;

use reqwest::header::{AUTHORIZATION, HeaderValue};
use serde::Deserialize;
use serde_json::json;

use crate::{ErrorKind, Hit, MAX_RESULTS, ProviderId, SearchError, http::Http};

#[derive(Deserialize)]
struct Response {
    results: Vec<Row>,
}

#[derive(Deserialize)]
struct Row {
    url: String,
    title: Option<String>,
    content: Option<String>,
    highlights: Option<Vec<String>>,
    excerpts: Option<Vec<String>>,
    #[serde(rename = "publishedDate")]
    exa_date: Option<String>,
    publish_date: Option<String>,
}

pub(super) fn search(
    http: &Http,
    provider: ProviderId,
    key: &HeaderValue,
    secrets: &[&str],
    query: &str,
    timeout: Duration,
) -> Result<Vec<Hit>, SearchError> {
    let endpoint = match provider {
        ProviderId::Exa => "https://api.exa.ai/search",
        ProviderId::Parallel => "https://api.parallel.ai/v1/search",
        ProviderId::Tavily => "https://api.tavily.com/search",
        _ => return Err(ErrorKind::ProviderNotAvailable.into()),
    };
    search_at(http, endpoint, provider, key, secrets, query, timeout)
}

fn search_at(
    http: &Http,
    endpoint: &str,
    provider: ProviderId,
    key: &HeaderValue,
    secrets: &[&str],
    query: &str,
    timeout: Duration,
) -> Result<Vec<Hit>, SearchError> {
    let (header, auth, payload) = match provider {
        ProviderId::Exa => (
            "x-api-key",
            key.clone(),
            json!({
                "query": query, "numResults": MAX_RESULTS,
                "contents": {"highlights": true}
            }),
        ),
        ProviderId::Parallel => (
            "x-api-key",
            key.clone(),
            json!({
                "search_queries": [query], "advanced_settings": {"max_results": MAX_RESULTS}, "mode": "fast"
            }),
        ),
        ProviderId::Tavily => (
            AUTHORIZATION.as_str(),
            super::bearer(key)?,
            json!({
                "query": query, "max_results": MAX_RESULTS, "search_depth": "basic",
                "include_answer": false, "include_raw_content": false, "include_images": false
            }),
        ),
        _ => return Err(ErrorKind::ProviderNotAvailable.into()),
    };
    let body = http.send(timeout, |client| {
        client.post(endpoint).header(header, auth).json(&payload)
    })?;
    decode(provider, &body, secrets)
}

fn decode(provider: ProviderId, body: &[u8], secrets: &[&str]) -> Result<Vec<Hit>, SearchError> {
    let response: Response =
        serde_json::from_slice(body).map_err(|_| ErrorKind::InvalidProviderResponse)?;
    response
        .results
        .into_iter()
        .take(MAX_RESULTS)
        .map(|row| {
            let (snippets, published) = match provider {
                ProviderId::Exa => (row.highlights, row.exa_date),
                ProviderId::Parallel => (row.excerpts, row.publish_date),
                ProviderId::Tavily => (row.content.map(|content| vec![content]), None),
                _ => return Err(ErrorKind::ProviderNotAvailable.into()),
            };
            let snippet = snippets.map(|value| value.join(" "));
            super::reject_reflections(
                secrets,
                [
                    Some(&row.url),
                    row.title.as_deref(),
                    snippet.as_deref(),
                    published.as_deref(),
                ],
            )?;
            let mut hit = super::hit(&row.url, row.title, snippet)?;
            hit.published_at = published.as_deref().and_then(super::tinyfish::date);
            Ok(hit)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[test]
    fn first_party_requests_keep_credentials_in_headers_and_normalize_results() {
        for (provider, list_field, response, expected) in [
            (
                ProviderId::Exa,
                "x-api-key",
                json!({"url":"https://example.org/exa", "highlights":["a","b"], "publishedDate":"2026-01-02"}),
                "a b",
            ),
            (
                ProviderId::Parallel,
                "x-api-key",
                json!({"url":"https://example.org/parallel", "excerpts":["c","d"], "publish_date":null}),
                "c d",
            ),
            (
                ProviderId::Tavily,
                "authorization",
                json!({"url":"https://example.org/tavily", "content":"e"}),
                "e",
            ),
        ] {
            let key = "synthetic-provider-key";
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let endpoint = format!("http://{}/search", server.local_addr().unwrap());
            let handle = thread::spawn(move || {
                let (mut stream, _) = server.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut headers = String::new();
                loop {
                    let offset = headers.len();
                    assert_ne!(reader.read_line(&mut headers).unwrap(), 0);
                    if &headers[offset..] == "\r\n" {
                        break;
                    }
                }
                let headers = headers.to_ascii_lowercase();
                assert!(headers.starts_with("post /search http/1.1\r\n"));
                let expected_header = if provider == ProviderId::Tavily {
                    format!("{list_field}: bearer {key}")
                } else {
                    format!("{list_field}: {key}")
                };
                assert!(headers.lines().any(|line| line == expected_header));
                assert_eq!(headers.matches(key).count(), 1);
                let len = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                let mut raw = vec![0; len];
                reader.read_exact(&mut raw).unwrap();
                assert!(!String::from_utf8_lossy(&raw).contains(key));
                let body: serde_json::Value = serde_json::from_slice(&raw).unwrap();
                match provider {
                    ProviderId::Exa => assert_eq!(
                        body,
                        json!({"query":"rust lang","numResults":8,"contents":{"highlights":true}})
                    ),
                    ProviderId::Parallel => assert_eq!(
                        body,
                        json!({"search_queries":["rust lang"],"advanced_settings":{"max_results":8},"mode":"fast"})
                    ),
                    ProviderId::Tavily => {
                        assert_eq!(body["query"], "rust lang");
                        assert_eq!(body["max_results"], 8);
                        assert_eq!(body["include_raw_content"], false);
                    }
                    _ => unreachable!(),
                }
                let response = json!({"results":[response]}).to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                    response.len()
                )
                .unwrap();
            });
            let http = Http::with_https_only(false).unwrap();
            let results = search_at(
                &http,
                &endpoint,
                provider,
                &HeaderValue::from_static(key),
                &[key],
                "rust lang",
                Duration::from_secs(3),
            )
            .unwrap();
            handle.join().unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0].snippet.as_deref(), Some(expected));
            if provider == ProviderId::Exa {
                assert_eq!(results[0].published_at.as_deref(), Some("2026-01-02"));
            }
        }
    }

    #[test]
    fn a_reflected_key_is_rejected_without_returning_any_provider_content() {
        let key = "synthetic-provider-key";
        for (provider, row) in [
            (
                ProviderId::Exa,
                json!({"url":"https://example.org","highlights":[key]}),
            ),
            (
                ProviderId::Parallel,
                json!({"url":"https://example.org","title":key,"excerpts":[]}),
            ),
            (
                ProviderId::Tavily,
                json!({"url":format!("https://example.org/{key}"),"content":"fixture"}),
            ),
        ] {
            let response = json!({"results":[row]}).to_string();
            assert_eq!(
                decode(provider, response.as_bytes(), &[key])
                    .err()
                    .unwrap()
                    .kind,
                ErrorKind::InvalidProviderResponse
            );
        }
    }
}
