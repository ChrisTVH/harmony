//! Execute only the configured HTTP call and pass bounded output to the filter.
use super::{
    binding::{Auth, Binding},
    projection,
};
use reqwest::{Client, Method, Url, header, redirect::Policy};
use serde_json::{Value, json};
use std::{hint::black_box, time::Duration};

pub(super) fn client(loopback_fixture: bool) -> Option<Client> {
    Client::builder()
        .https_only(!(cfg!(test) && loopback_fixture))
        .no_proxy()
        .http1_only()
        .redirect(Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(12))
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .ok()
}

pub(super) async fn send(
    url: Url,
    method: Method,
    name: header::HeaderName,
    binding: &Binding,
    body: Value,
    key: &[u8],
    client: &Client,
) -> Option<Value> {
    if url.scheme() != "https"
        && !(cfg!(test) && url.scheme() == "http" && url.host_str() == Some("127.0.0.1"))
    {
        return None;
    }
    let credential = binding.auth.credential(key);
    let mut authorization = header::HeaderValue::from_bytes(&credential.0).ok()?;
    authorization.set_sensitive(true);
    let mut req = client
        .request(method.clone(), url)
        .header(name, authorization)
        .header(header::ACCEPT, "application/json");
    if method != Method::GET {
        req = req
            .header(header::CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(&body).ok()?);
    }
    let mut response = req.send().await.ok()?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Some(json!({"status":"http-error","code":status}));
    }
    let mut raw = Vec::new();
    let result = async {
        while let Some(chunk) = response.chunk().await.ok()? {
            if raw.len() + chunk.len() > 16_384 {
                return None;
            }
            raw.extend_from_slice(&chunk);
        }
        let basic = matches!(binding.auth, Auth::Basic(_))
            .then(|| std::str::from_utf8(&credential.0[6..]).ok())
            .flatten();
        projection::filter(&raw, &binding.output, key, basic, status)
    }
    .await;
    raw.fill(0);
    black_box(&mut raw);
    Some(result.unwrap_or_else(|| json!({"status":"http-success-no-output","code":status})))
}
