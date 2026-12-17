use harmony_core::Error;
use reqwest::{Client, Url, header, redirect::Policy};
use std::time::Duration;

use super::{content, target};

const MAX_BODY: usize = 256 * 1024;

pub(super) enum Response {
    Document(content::Document),
    Redirect { from: String, to: String },
}

pub(super) fn fetch(
    url: Url,
    accept: &'static str,
    timeout: Duration,
    report_redirect: bool,
) -> Result<Response, Error> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| transport_failed())?;
    let result = runtime.block_on(async {
        tokio::time::timeout(timeout, download(url, accept, report_redirect))
            .await
            .map_err(|_| Error::new("fetch_timeout", "The web fetch exceeded its deadline."))?
    });
    // System DNS can finish after the deadline; don't wait for a blocking
    // resolver on timeout. No HTTP request can start after this future is dropped.
    runtime.shutdown_background();
    result
}

async fn download(
    url: Url,
    accept: &'static str,
    report_redirect: bool,
) -> Result<Response, Error> {
    let host = url.domain().ok_or_else(transport_failed)?;
    let absolute_host = format!("{host}.");
    let records = tokio::net::lookup_host((absolute_host.as_str(), 443))
        .await
        .map_err(|_| Error::new("dns_failed", "The public host could not be resolved."))?;
    let checked = target::addresses(records)?;
    let client = Client::builder()
        .https_only(true)
        .no_proxy()
        .http1_only()
        .redirect(Policy::none())
        .retry(reqwest::retry::never())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        // Only these already-checked addresses are available to the connector.
        // The original DNS name still controls SNI and TLS verification.
        .resolve_to_addrs(host, &checked)
        .build()
        .map_err(|_| transport_failed())?;
    let response = client
        .get(url.clone())
        .header(header::USER_AGENT, "Harmony-WebFetch/1")
        .header(header::ACCEPT, accept)
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| transport_failed())?;
    if !response
        .remote_addr()
        .is_some_and(|address| checked.contains(&address))
    {
        return Err(Error::new(
            "destination_denied",
            "The response peer did not match the validated DNS addresses.",
        ));
    }
    inspect_response(&url, response, report_redirect).await
}

async fn inspect_response(
    url: &Url,
    response: reqwest::Response,
    report_redirect: bool,
) -> Result<Response, Error> {
    let status = response.status().as_u16();
    if report_redirect && matches!(status, 301 | 302 | 303 | 307 | 308) {
        let invalid = || {
            Error::new(
                "invalid_redirect",
                "The redirect did not provide a valid public HTTPS URL.",
            )
        };
        let mut locations = response.headers().get_all(header::LOCATION).iter();
        let location = locations
            .next()
            .and_then(|value| value.to_str().ok())
            .ok_or_else(invalid)?;
        if locations.next().is_some()
            || location.is_empty()
            || location.len() > 2048
            || location
                .bytes()
                .any(|b| !b.is_ascii_graphic() || b == b'\\')
        {
            return Err(invalid());
        }
        let next = url.join(location).map_err(|_| invalid())?;
        let next = target::parse(next.as_str()).map_err(|_| invalid())?;
        // Return a destination for a separate reviewed request; never dial it here.
        return Ok(Response::Redirect {
            from: url.as_str().into(),
            to: next.as_str().into(),
        });
    }
    read_response(url, response).await.map(Response::Document)
}

async fn read_response(
    url: &Url,
    mut response: reqwest::Response,
) -> Result<content::Document, Error> {
    if response.status().is_redirection() {
        return Err(Error::new(
            "redirect_blocked",
            "Redirects are not followed. Supply the final public HTTPS URL.",
        ));
    }
    if response.status() != reqwest::StatusCode::OK {
        let status = response.status().as_u16();
        let message = match status {
            404 => "HTTP 404: check the requested URL.",
            429 => "HTTP 429: the server is rate limiting requests. Wait before retrying.",
            401 | 403 => "The server denied access. Use a public URL.",
            500..=599 => "The server could not complete the request. Try again later.",
            _ => "The server did not return a full successful response.",
        };
        return Err(Error {
            code: "http_status",
            message,
            data: Some(serde_json::json!({"http_status":status})),
        });
    }
    for encoding in response.headers().get_all(header::CONTENT_ENCODING) {
        if !encoding.as_bytes().eq_ignore_ascii_case(b"identity") {
            return Err(Error::new(
                "unsupported_content",
                "Compressed responses are not accepted.",
            ));
        }
    }
    let mut types = response.headers().get_all(header::CONTENT_TYPE).iter();
    let kind = content::content_type(types.next().and_then(|v| v.to_str().ok()).unwrap_or(""))?;
    if types.next().is_some() {
        return Err(Error::new(
            "unsupported_content",
            "Expected exactly one Content-Type header.",
        ));
    }
    let too_large = || {
        Error::new(
            "fetch_too_large",
            "The response exceeds the 256 KiB download limit.",
        )
    };
    if response
        .content_length()
        .is_some_and(|len| len > MAX_BODY as u64)
    {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| transport_failed())? {
        if chunk.len() > MAX_BODY - bytes.len() {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    content::Document::new(url.as_str().into(), kind, bytes)
}

fn transport_failed() -> Error {
    Error::new("fetch_failed", "The HTTPS request could not be completed.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
    };

    fn fixture(reply: Vec<u8>, report_redirect: bool) -> Result<Response, Error> {
        // This isolated fixture tests the response reader, not destination
        // policy. The production transport cannot be pointed at this listener.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = BufReader::new(&socket);
            let mut line = String::new();
            while request.read_line(&mut line).unwrap() > 0 && line != "\r\n" {
                line.clear();
            }
            socket.write_all(&reply).unwrap();
        });
        let url = Url::parse(&format!("http://{address}/")).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(async {
            let response = Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .timeout(Duration::from_secs(3))
                .build()
                .unwrap()
                .get(url.clone())
                .send()
                .await
                .unwrap();
            let origin = Url::parse("https://example.org/guide").unwrap();
            inspect_response(&origin, response, report_redirect).await
        });
        worker.join().unwrap();
        result
    }

    #[test]
    fn reports_only_the_numeric_status_and_safe_guidance() {
        for status in [404, 429, 503, 206] {
            let reply = format!(
                "HTTP/1.1 {status} Fixture\r\nX-Info: Private\r\nContent-Length: 7\r\n\r\nPrivate"
            );
            let error = fixture(reply.into_bytes(), false).err().unwrap();
            assert_eq!(error.code, "http_status");
            assert_eq!(error.data, Some(serde_json::json!({"http_status":status})));
            assert!(!error.message.contains("Private") && !error.message.contains("Fixture"));
        }
    }

    #[test]
    fn rejects_multiple_media_type_fields() {
        let reply = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Type: text/html\r\nContent-Length: 0\r\n\r\n";
        assert_eq!(
            fixture(reply.to_vec(), false).err().unwrap().code,
            "unsupported_content"
        );
    }

    #[test]
    fn reads_utf8_and_refuses_redirects_or_oversized_bodies() {
        let Response::Document(ok) = fixture(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\nConnection: close\r\n\r\nExample".to_vec(), false).unwrap_or_else(|error| panic!("{}", error.code)) else {
            panic!("expected a document")
        };
        assert_eq!(ok.preview()["text"], "Example");
        let redirect = b"HTTP/1.1 302 Found\r\nLocation: /next#section\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        assert_eq!(
            fixture(redirect.to_vec(), false).err().unwrap().code,
            "redirect_blocked"
        );
        let Response::Redirect { from, to } =
            fixture(redirect.to_vec(), true).unwrap_or_else(|error| panic!("{}", error.code))
        else {
            panic!("expected a redirect hint")
        };
        assert_eq!(from, "https://example.org/guide");
        assert_eq!(to, "https://example.org/next");
        let insecure = b"HTTP/1.1 302 Found\r\nLocation: http://example.org/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        assert_eq!(
            fixture(insecure.to_vec(), true).err().unwrap().code,
            "invalid_redirect"
        );
        let size = fixture(format!("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", MAX_BODY + 1).into_bytes(), false);
        assert_eq!(size.err().unwrap().code, "fetch_too_large");
    }
}
