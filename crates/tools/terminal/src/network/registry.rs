//! Translate read-only mirror requests into independent public GET/HEAD requests.
//! Client headers, request bodies, cookies and credentials never cross the sandbox.
use super::{
    bridge::ADDRESS,
    origins::{addresses, denied},
};
use reqwest::{Client, Url, header, redirect::Policy};
use std::{io, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_METADATA: usize = 4 * 1024 * 1024;
pub(super) fn local(index: usize) -> String {
    format!("http://{ADDRESS}/r/{index}/")
}
pub(super) struct Reply {
    pub(super) status: u16,
    pub(super) kind: &'static str,
    pub(super) body: Vec<u8>,
}

fn target(path: &str, origins: &[String]) -> io::Result<(Url, usize)> {
    if path.len() > 4096 || !path.is_ascii() || path.contains(['\\', '#']) {
        return Err(denied());
    }
    let rest = path.strip_prefix("/r/").ok_or_else(denied)?;
    let (index, sub) = rest.split_once('/').ok_or_else(denied)?;
    let n = index.parse::<usize>().map_err(|_| denied())?;
    if index != n.to_string() || sub.starts_with('/') {
        return Err(denied());
    }
    let origin = origins.get(n).ok_or_else(denied)?;
    let url = Url::parse(&format!("{origin}/{sub}")).map_err(|_| denied())?;
    if url.origin().ascii_serialization() != *origin {
        return Err(denied());
    }
    Ok((url, n))
}
fn tarball(value: &mut serde_json::Value, origins: &[String]) -> io::Result<()> {
    let Some(dist) = value.get_mut("dist").and_then(|v| v.get_mut("tarball")) else {
        return Ok(());
    };
    let input = dist.as_str().ok_or_else(denied)?;
    let url = Url::parse(input).map_err(|_| denied())?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(denied());
    }
    let origin = url.origin().ascii_serialization();
    if let Some(idx) = origins.iter().position(|x| x == &origin) {
        let tail = url
            .as_str()
            .strip_prefix(&format!("{origin}/"))
            .ok_or_else(denied)?;
        *dist = serde_json::Value::String(format!("{}{tail}", local(idx)));
    } else {
        // A registry cannot redirect the package manager to file:, an unapproved
        // host, or a different local service through its packument.
        *dist = serde_json::Value::String(format!("http://{ADDRESS}/unapproved-artifact"));
    }
    Ok(())
}
pub(super) fn metadata(bytes: Vec<u8>, origins: &[String]) -> io::Result<Vec<u8>> {
    if bytes.len() > MAX_METADATA {
        return Err(denied());
    }
    let mut doc: serde_json::Value = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
    let mut changed = false;
    if let Some(items) = doc.get_mut("versions").and_then(|v| v.as_object_mut()) {
        for v in items.values_mut() {
            tarball(v, origins)?;
        }
        changed = true;
    }
    if doc.get("dist").is_some() {
        tarball(&mut doc, origins)?;
        changed = true
    }
    if changed {
        let result = serde_json::to_vec(&doc).map_err(io::Error::other)?;
        if result.len() > MAX_METADATA {
            return Err(denied());
        }
        Ok(result)
    } else {
        Ok(bytes)
    }
}
pub(super) async fn get(
    url: &Url,
    head: bool,
    origins: &[String],
    remaining: &std::sync::atomic::AtomicUsize,
) -> io::Result<Reply> {
    let host = url.domain().ok_or_else(denied)?;
    let port = url.port_or_known_default().ok_or_else(denied)?;
    let records = addresses(host, port).await?;
    let client = Client::builder()
        .no_proxy()
        .http1_only()
        .redirect(Policy::none())
        .retry(reqwest::retry::never())
        .no_gzip()
        .no_deflate()
        .no_brotli()
        .no_zstd()
        .resolve_to_addrs(host, &records)
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(io::Error::other)?;
    permitted(url)?;
    let mut r = client
        .request(
            if head {
                reqwest::Method::HEAD
            } else {
                reqwest::Method::GET
            },
            url.clone(),
        )
        .header(
            header::ACCEPT,
            "application/vnd.npm.install-v1+json, application/json, */*",
        )
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(io::Error::other)?;
    if !r.remote_addr().is_some_and(|a| records.contains(&a)) {
        return Err(denied());
    }
    let status = r.status().as_u16();
    if status != 200 {
        return Ok(Reply {
            status: if status == 404 { 404 } else { 502 },
            kind: "text/plain",
            body: vec![],
        });
    }
    if r.headers()
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err(denied());
    }
    let mime = r
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .unwrap_or("");
    let is_json = mime == "application/json" || mime.ends_with("+json");
    let limit = if is_json { MAX_METADATA } else { MAX_BYTES };
    if r.content_length().is_some_and(|n| n > limit as u64) {
        return Err(denied());
    }
    let mut body = Vec::new();
    if !head {
        while let Some(chunk) = r.chunk().await.map_err(io::Error::other)? {
            if chunk.len() > limit - body.len()
                || remaining
                    .try_update(
                        std::sync::atomic::Ordering::Relaxed,
                        std::sync::atomic::Ordering::Relaxed,
                        |n| n.checked_sub(chunk.len()),
                    )
                    .is_err()
            {
                return Err(denied());
            }
            body.extend_from_slice(&chunk);
        }
        if is_json {
            body = metadata(body, origins)?;
        }
    }
    Ok(Reply {
        status: 200,
        kind: if is_json {
            "application/json"
        } else {
            "application/octet-stream"
        },
        body,
    })
}
pub(super) async fn serve<F, Fut>(mut io: UnixStream, origins: &[String], get: F) -> io::Result<()>
where
    F: FnOnce(Url, bool) -> Fut,
    Fut: std::future::Future<Output = io::Result<Reply>>,
{
    let result = async {
        let mut msg = Vec::new();
        loop {
            let mut buf = [0; 1024];
            let n = io.read(&mut buf).await?;
            if n == 0 {
                return Err(denied());
            }
            msg.extend_from_slice(&buf[..n]);
            if msg.len() > 8192 {
                return Err(denied());
            }
            if msg.windows(4).any(|p| p == b"\r\n\r\n") {
                break;
            }
        }
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut request = httparse::Request::new(&mut headers);
        if request.parse(&msg).map_err(io::Error::other)? != httparse::Status::Complete(msg.len()) {
            return Err(denied());
        }
        if request.headers.iter().any(|h| {
            [
                "Content-Length",
                "Transfer-Encoding",
                "Upgrade",
                "Authorization",
                "Proxy-Authorization",
                "Cookie",
            ]
            .iter()
            .any(|n| h.name.eq_ignore_ascii_case(n))
        }) {
            return Err(denied());
        }
        let head = match request.method {
            Some("GET") => false,
            Some("HEAD") => true,
            _ => return Err(denied()),
        };
        let (url, _) = target(request.path.ok_or_else(denied)?, origins)?;
        permitted(&url)?;
        let result = get(url.clone(), head).await?;
        permitted(&url)?;
        Ok(result)
    }
    .await;
    let r = result.unwrap_or(Reply {
        status: 403,
        kind: "text/plain",
        body: vec![],
    });
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nContent-Type: {}\r\nConnection: close\r\n\r\n",
        r.status,
        if r.status == 200 { "OK" } else { "Unavailable" },
        r.body.len(),
        r.kind
    );
    io.write_all(header.as_bytes()).await?;
    io.write_all(&r.body).await?;
    io.shutdown().await
}

fn permitted(url: &Url) -> io::Result<()> {
    harmony_core::permissions::LocalPolicy::load()
        .and_then(|p| p.reviewed("web.fetch", &[url.as_str()]))
        .map_err(|_| denied())
}
