use std::{sync::OnceLock, time::Duration};

use reqwest::{Client, RequestBuilder, header::HeaderValue};
use serde::Deserialize;
use serde_json::Value;
use time::format_description::{self, BorrowedFormatItem, well_known::Rfc3339};
use time::{Date, OffsetDateTime, UtcOffset};

use crate::{ErrorKind, Hit, MAX_RESULTS, SearchError, http::Http};

const ENDPOINT: &str = "https://api.search.tinyfish.ai/";
const API_KEY_HEADER: &str = "x-api-key";

#[derive(Deserialize)]
struct Response {
    results: Vec<Row>,
}

#[derive(Deserialize)]
struct Row {
    url: String,
    title: Option<String>,
    snippet: Option<String>,
    date: Option<Value>,
}

pub(super) fn search(
    http: &Http,
    key: &HeaderValue,
    query: &str,
    timeout: Duration,
) -> Result<Vec<Hit>, SearchError> {
    search_at(http, ENDPOINT, key, query, timeout)
}

fn search_at(
    http: &Http,
    endpoint: &str,
    key: &HeaderValue,
    query: &str,
    timeout: Duration,
) -> Result<Vec<Hit>, SearchError> {
    let literal_key = key
        .to_str()
        .ok()
        .filter(|key| !key.is_empty())
        .ok_or(ErrorKind::AuthenticationFailed)?;
    let body = http.send(timeout, |client| request(client, endpoint, key, query))?;
    decode(&body, literal_key)
}

fn request(client: &Client, endpoint: &str, key: &HeaderValue, query: &str) -> RequestBuilder {
    let mut key = key.clone();
    key.set_sensitive(true);
    client
        .get(endpoint)
        .query(&[("query", query)])
        .header(API_KEY_HEADER, key)
}

fn decode(body: &[u8], key: &str) -> Result<Vec<Hit>, SearchError> {
    let response: Response =
        serde_json::from_slice(body).map_err(|_| ErrorKind::InvalidProviderResponse)?;
    let reject_reflection = |fields: [Option<&str>; 4]| {
        if fields
            .into_iter()
            .flatten()
            .any(|field| field.contains(key))
        {
            return Err(ErrorKind::InvalidProviderResponse);
        }
        Ok(())
    };
    response
        .results
        .into_iter()
        .take(MAX_RESULTS)
        .map(|row| {
            let raw_date = row.date.as_ref().and_then(Value::as_str);
            reject_reflection([
                Some(&row.url),
                row.title.as_deref(),
                row.snippet.as_deref(),
                raw_date,
            ])?;
            let mut hit = super::hit(&row.url, row.title, row.snippet)?;
            hit.published_at = raw_date.and_then(date);
            // Normalization can introduce a match (for example, a host is lowercased).
            reject_reflection([
                Some(&hit.url),
                hit.title.as_deref(),
                hit.snippet.as_deref(),
                hit.published_at.as_deref(),
            ])?;
            Ok(hit)
        })
        .collect()
}

pub(super) fn date(value: &str) -> Option<String> {
    if value.len() == 10 {
        static DATE_FORMAT: OnceLock<Vec<BorrowedFormatItem<'static>>> = OnceLock::new();
        let format = DATE_FORMAT.get_or_init(|| {
            format_description::parse_borrowed::<2>("[year]-[month]-[day]")
                .expect("the literal date format is valid")
        });
        let parsed = Date::parse(value, format).ok()?;
        // Keep dates at their original precision and reject noncanonical forms.
        return (parsed.to_string() == value).then(|| value.to_owned());
    }
    let bytes = value.as_bytes();
    // Keep the accepted separators. Do not let time coerce leap seconds
    // into the last nanosecond of the previous second.
    if !matches!(bytes.get(10), Some(b'T' | b't' | b' ')) || bytes.get(17..19) == Some(b"60") {
        return None;
    }
    let utc = OffsetDateTime::parse(value, &Rfc3339)
        .ok()?
        .checked_to_offset(UtcOffset::UTC)?;
    let mut formatted = utc.format(&Rfc3339).ok()?;
    // Preserve the former AutoSi output: zero, three, six or nine digits.
    if let Some(dot) = formatted.find('.') {
        let zone = formatted.len() - 1; // Formatting UTC ends in Z.
        let digits = zone - dot - 1;
        let padding = digits.div_ceil(3) * 3 - digits;
        formatted.insert_str(zone, &"00"[..padding]);
    }
    Some(formatted)
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    use serde_json::json;

    use super::*;

    const KEY: &str = "synthetic-tinyfish-fixture-key";
    const QUERY: &str = "crustáceo 🦀 & rust?";

    fn reply(status: &str, body: &str) -> Result<Vec<Hit>, SearchError> {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/", server.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let http = Http::with_https_only(false).unwrap();
        let worker = thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            loop {
                line.clear();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            stream.write_all(response.as_bytes()).unwrap();
        });
        let result = search_at(
            &http,
            &endpoint,
            &HeaderValue::from_static(KEY),
            QUERY,
            Duration::from_secs(2),
        );
        worker.join().unwrap();
        result
    }

    #[test]
    fn builds_get_with_only_query_and_a_sensitive_api_key_header() {
        let req = request(
            &Client::new(),
            ENDPOINT,
            &HeaderValue::from_static(KEY),
            QUERY,
        )
        .build()
        .unwrap();
        assert_eq!(req.method(), reqwest::Method::GET);
        let mut base = req.url().clone();
        base.set_query(None);
        assert_eq!(base.as_str(), "https://api.search.tinyfish.ai/");
        assert_eq!(
            req.url().query_pairs().collect::<Vec<_>>(),
            [("query".into(), QUERY.into())]
        );
        assert!(req.body().is_none());
        assert_eq!(req.headers().len(), 1);
        let key = &req.headers()[API_KEY_HEADER];
        assert_eq!(key, KEY);
        assert!(key.is_sensitive());
        assert!(!format!("{req:?}").contains(KEY));
    }

    #[test]
    fn normalizes_dates_and_ranked_hits_from_a_local_rest_response() {
        let body = json!({"results":[
            {"url":"HTTPS://EXAMPLE.ORG/a","title":" First ","snippet":"🦀".repeat(250),
             "date":"2026-03-02T01:30:05.123+02:00"},
            {"url":"https://example.org/b","date":"2024-02-29"},
            {"url":"https://example.org/c","title":null,"snippet":" ","date":"2025-02-29"},
            {"url":"https://example.org/d","date":"yesterday"},
            {"url":"https://example.org/e","date":"2026-3-2"},
            {"url":"https://example.org/f","date":1772415000},
            {"url":"https://example.org/g"}
        ]});
        let results = reply("200 OK", &body.to_string()).unwrap();
        assert_eq!(
            serde_json::to_value(results).unwrap(),
            json!([
                {"url":"https://example.org/a","title":"First","snippet":"🦀".repeat(192),
                 "published_at":"2026-03-01T23:30:05.123Z"},
                {"url":"https://example.org/b","published_at":"2024-02-29"},
                {"url":"https://example.org/c"},
                {"url":"https://example.org/d"},
                {"url":"https://example.org/e"},
                {"url":"https://example.org/f"},
                {"url":"https://example.org/g"}
            ])
        );
    }

    #[test]
    fn preserves_publication_date_precision_and_normalizes_offsets() {
        for (input, expected) in [
            ("2024-02-29", "2024-02-29"),
            ("2026-01-01t00:15:00.1+01:00", "2025-12-31T23:15:00.100Z"),
            (
                "2026-12-31T23:59:59.1234-03:30",
                "2027-01-01T03:29:59.123400Z",
            ),
            (
                "2026-12-31T23:59:59.1234567Z",
                "2026-12-31T23:59:59.123456700Z",
            ),
            (
                "2016-12-31T23:59:59.999999999Z",
                "2016-12-31T23:59:59.999999999Z",
            ),
            ("2026-12-31 10:00:00.000z", "2026-12-31T10:00:00Z"),
        ] {
            assert_eq!(date(input).as_deref(), Some(expected), "{input}");
        }
    }

    #[test]
    fn omits_unsupported_dates_without_discarding_the_hit() {
        let dates = [
            "2016-12-31T23:59:60Z",
            "2017-01-01T00:59:60+01:00",
            "9999-12-31T23:59:59-01:00",
            "0000-01-01T00:00:00+01:00",
            "2026-01-01X00:00:00Z",
            "2026-01-01T00:00:00+02",
            "2026-01-01T00:00:00Z[UTC]",
        ];
        let rows: Vec<_> = dates
            .iter()
            .map(|date| {
                json!({
                    "url": "https://example.org/",
                    "date": date,
                })
            })
            .collect();
        let hits = reply("200 OK", &json!({"results": rows}).to_string()).unwrap();
        assert_eq!(hits.len(), dates.len());
        assert!(hits.iter().all(|hit| hit.published_at.is_none()));
    }

    #[test]
    fn limits_results_without_changing_provider_order() {
        let rows: Vec<_> = (0..MAX_RESULTS + 1)
            .map(|i| json!({"url":format!("https://example.org/{i}")}))
            .collect();
        let body = json!({"results":rows}).to_string();
        assert_eq!(
            serde_json::to_value(reply("200 OK", &body).unwrap()).unwrap(),
            json!(rows[..MAX_RESULTS])
        );
    }

    #[test]
    fn distinguishes_confirmed_empty_results_from_invalid_data() {
        assert!(reply("200 OK", r#"{"results":[]}"#).unwrap().is_empty());
        for body in [
            "not JSON",
            r#"{"query":"missing results"}"#,
            r#"{"results":null}"#,
            r#"{"results":[{"url":"file:///private"}]}"#,
        ] {
            let error = reply("200 OK", body).err().expect("invalid response");
            assert_eq!(error.kind, ErrorKind::InvalidProviderResponse);
            assert_eq!(error.retry_after_seconds, None);
        }
    }

    #[test]
    fn rejects_keys_reflected_by_successful_results() {
        let bodies = [
            json!({"results":[{"url":format!("https://example.org/{KEY}")}]}).to_string(),
            r#"{"results":[{"url":"https://example.org/","title":"reflection: \u0073ynthetic-tinyfish-fixture-key"}]}"#.to_owned(),
            json!({"results":[{"url":"https://example.org/","snippet":KEY}]}).to_string(),
            json!({"results":[{"url":"https://example.org/","date":KEY}]}).to_string(),
            json!({"results":[{"url":format!("https://{}.example.org/", KEY.to_ascii_uppercase())}]}).to_string(),
        ];
        for body in bodies {
            let error = reply("200 OK", &body)
                .err()
                .expect("reflected key rejected");
            assert_eq!(error.kind, ErrorKind::InvalidProviderResponse);
            assert_eq!(error.retry_after_seconds, None);
            assert!(!format!("{error:?} {:?}", error.kind.public_error()).contains(KEY));
        }
    }

    #[test]
    fn suppresses_malicious_bodies_in_transport_and_decoding_errors() {
        let body = format!("malicious provider body with reflected key {KEY}");
        for (status, expected) in [
            ("401 Unauthorized", ErrorKind::AuthenticationFailed),
            ("402 Payment Required", ErrorKind::QuotaExhausted),
            ("429 Too Many Requests", ErrorKind::RateLimited),
            ("200 OK", ErrorKind::InvalidProviderResponse),
        ] {
            let error = reply(status, &body).err().expect("safe provider error");
            assert_eq!(error.kind, expected);
            assert_eq!(
                error.retry_after_seconds,
                (expected == ErrorKind::RateLimited).then_some(60)
            );
            let diagnostic = format!("{error:?} {:?}", error.kind.public_error());
            assert!(!diagnostic.contains(KEY));
            assert!(!diagnostic.contains("malicious provider body"));
        }
    }
}
