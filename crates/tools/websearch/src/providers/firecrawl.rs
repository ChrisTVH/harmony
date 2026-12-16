use std::time::Duration;

use reqwest::header::{AUTHORIZATION, HeaderValue};
use serde::Deserialize;
use serde_json::json;

use crate::{ErrorKind, Hit, MAX_RESULTS, SearchError, http::Http};

const ENDPOINT: &str = "https://api.firecrawl.dev/v2/search";

#[derive(Deserialize)]
struct Response {
    success: bool,
    data: Data,
}

#[derive(Deserialize)]
struct Data {
    web: Vec<Row>,
}

#[derive(Deserialize)]
struct Row {
    url: String,
    title: Option<String>,
    description: Option<String>,
}

pub(super) fn search(
    http: &Http,
    key: Option<&HeaderValue>,
    secrets: &[&str],
    query: &str,
    timeout: Duration,
) -> Result<Vec<Hit>, SearchError> {
    let authorization = key.map(super::bearer).transpose()?;
    let body = http.send(timeout, |client| {
        let request = request(client, ENDPOINT, query);
        if let Some(header) = authorization {
            request.header(AUTHORIZATION, header)
        } else {
            request
        }
    })?;
    decode_reviewed(&body, secrets)
}

#[cfg(test)]
fn search_at(
    http: &Http,
    endpoint: &str,
    query: &str,
    timeout: Duration,
) -> Result<Vec<Hit>, SearchError> {
    let body = http.send(timeout, |client| request(client, endpoint, query))?;
    decode(&body)
}

fn request(client: &reqwest::Client, endpoint: &str, query: &str) -> reqwest::RequestBuilder {
    // Search metadata only. Do not send a key or request page content.
    client
        .post(endpoint)
        .json(&json!({"query": query, "limit": MAX_RESULTS, "sources": ["web"]}))
}

#[cfg(test)]
fn decode(body: &[u8]) -> Result<Vec<Hit>, SearchError> {
    decode_reviewed(body, &[])
}

fn decode_reviewed(body: &[u8], secrets: &[&str]) -> Result<Vec<Hit>, SearchError> {
    let response: Response =
        serde_json::from_slice(body).map_err(|_| ErrorKind::InvalidProviderResponse)?;
    if !response.success {
        return Err(ErrorKind::InvalidProviderResponse.into());
    }
    response
        .data
        .web
        .into_iter()
        .take(MAX_RESULTS)
        .map(|row| {
            super::reject_reflections(
                secrets,
                [
                    Some(&row.url),
                    row.title.as_deref(),
                    row.description.as_deref(),
                ],
            )?;
            super::hit(&row.url, row.title, row.description)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread;

    use super::*;

    #[test]
    fn anonymous_rest_fixture_normalizes_ranked_results() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/v2/search", server.local_addr().unwrap());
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
            assert!(headers.starts_with("post /v2/search http/1.1\r\n"));
            assert!(!headers.contains("authorization:"));
            let length = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            let mut query = vec![0; length];
            reader.read_exact(&mut query).unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&query).unwrap(),
                json!({"query":"cangrejo 🦀","limit":8,"sources":["web"]})
            );
            let fixture = json!({"success":true,"data":{"web":[
                {"url":"HTTPS://EXAMPLE.ORG/a","title":" First ","description":"🦀".repeat(250)},
                {"url":"https://example.org/b"}
            ]}})
            .to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{fixture}",
                fixture.len()
            )
            .unwrap();
        });
        let results = search_at(
            &Http::with_https_only(false).unwrap(),
            &endpoint,
            "cangrejo 🦀",
            Duration::from_secs(2),
        )
        .unwrap();
        handle.join().unwrap();
        assert_eq!(
            serde_json::to_value(results).unwrap(),
            json!([
                {"url":"https://example.org/a","title":"First","snippet":"🦀".repeat(192)},
                {"url":"https://example.org/b"}
            ])
        );
    }

    #[test]
    fn confirmed_empty_is_not_an_invalid_response() {
        assert!(
            decode(br#"{"success":true,"data":{"web":[]}}"#)
                .unwrap()
                .is_empty()
        );
        for body in [
            "not JSON",
            r#"{"success":true,"data":{}}"#,
            r#"{"success":false,"data":{"web":[]}}"#,
            r#"{"success":true,"data":{"web":[{"url":"file:///private"}]}}"#,
        ] {
            assert!(matches!(
                decode(body.as_bytes()),
                Err(SearchError {
                    kind: ErrorKind::InvalidProviderResponse,
                    ..
                })
            ));
        }
    }
}
