//! One HTTP operation from the operator's launch registry. The private frame
//! carries a binding ID, public body, and key; never an endpoint or header.
use reqwest::{Client, Method, Url, header, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    hint::black_box,
    io::{self, Read, Write},
    time::Duration,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    id: String,
    url: String,
    method: String,
    auth: Auth,
    fields: Vec<Field>,
    output: Projection,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Auth {
    header: String,
    prefix: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Field {
    name: String,
    kind: Kind,
    #[serde(default)]
    required: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Kind {
    String,
    Strings,
    Number,
    Boolean,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Projection {
    name: String,
    path: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    target: String,
    body: Value,
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 48
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && value.as_bytes()[0].is_ascii_alphabetic()
        && !matches!(value, "__proto__" | "constructor" | "prototype")
}

impl Binding {
    fn prepare(&self, body: &Value) -> Option<(Url, Method, header::HeaderName)> {
        let url = Url::parse(&self.url).ok()?;
        let host = url.domain()?;
        if url.scheme() != "https"
            || self.url.len() > 512
            || !host.contains('.')
            || host.ends_with('.')
            || host.ends_with(".local")
            || host.ends_with(".localhost")
            || url.port_or_known_default() != Some(443)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !identifier(&self.id)
            || !identifier(&self.output.name)
            || !(1..=6).contains(&self.output.path.len())
            || self
                .output
                .path
                .iter()
                .any(|part| part != "*" && !identifier(part))
        {
            return None;
        }
        let method = match self.method.as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            "PUT" => Method::PUT,
            "PATCH" => Method::PATCH,
            "DELETE" => Method::DELETE,
            _ => return None,
        };
        let auth_name = header::HeaderName::from_bytes(self.auth.header.as_bytes()).ok()?;
        if !matches!(
            auth_name.as_str(),
            "authorization" | "x-api-key" | "api-key" | "x-auth-token"
        ) || self.auth.prefix.len() > 48
            || !self
                .auth
                .prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-' | b'_'))
        {
            return None;
        }
        let body = body.as_object()?;
        if self.fields.len() > 16 || (method == Method::GET && !body.is_empty()) {
            return None;
        }
        let fields = &self.fields;
        if fields.iter().enumerate().any(|(i, field)| {
            !identifier(&field.name)
                || fields[..i]
                    .iter()
                    .any(|existing| existing.name == field.name)
                || (field.required && !body.contains_key(&field.name))
        }) || body.iter().any(|(name, value)| {
            !fields
                .iter()
                .any(|field| field.name == *name && field.kind.accepts(value))
        }) {
            return None;
        }
        Some((url, method, auth_name))
    }
}

impl Kind {
    fn accepts(&self, value: &Value) -> bool {
        match self {
            Self::String => value
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 512),
            Self::Strings => value.as_array().is_some_and(|values| {
                (1..=8).contains(&values.len()) && values.iter().all(|v| Self::String.accepts(v))
            }),
            Self::Number => value.is_number(),
            Self::Boolean => value.is_boolean(),
        }
    }
}

pub fn run(launch_binding: &str, mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    let reply = (|| {
        if launch_binding.len() > 4096 {
            return None;
        }
        let binding: Binding = serde_json::from_str(launch_binding).ok()?;
        let mut size = [0; 4];
        input.read_exact(&mut size).ok()?;
        let size = u32::from_be_bytes(size) as usize;
        if !(1..=2048).contains(&size) {
            return None;
        }
        let mut metadata = vec![0; size];
        input.read_exact(&mut metadata).ok()?;
        let request: Request = serde_json::from_slice(&metadata).ok()?;
        if request.target != binding.id || serde_json::to_vec(&request.body).ok()?.len() > 768 {
            return None;
        }
        let (url, method, auth_name) = binding.prepare(&request.body)?;
        let mut key = Vec::with_capacity(513);
        let result = (|| {
            input.take(513).read_to_end(&mut key).ok()?;
            if !(1..=512).contains(&key.len()) || !key.iter().all(|b| (0x21..=0x7e).contains(b)) {
                return None;
            }
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            let result = runtime.block_on(send(
                url,
                method,
                auth_name,
                binding,
                request.body,
                &key,
                false,
            ));
            runtime.shutdown_background();
            result
        })();
        key.fill(0);
        black_box(&mut key);
        result
    })();
    writeln!(
        output,
        "{}",
        reply.unwrap_or_else(|| json!({"status":"unavailable"}))
    )
}

async fn send(
    url: Url,
    method: Method,
    name: header::HeaderName,
    binding: Binding,
    body: Value,
    key: &[u8],
    loopback_fixture: bool,
) -> Option<Value> {
    let allow_plain = cfg!(test)
        && loopback_fixture
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1");
    let mut bytes = binding.auth.prefix.into_bytes();
    bytes.extend_from_slice(key);
    let header_value = header::HeaderValue::from_bytes(&bytes);
    bytes.fill(0);
    black_box(&mut bytes);
    let mut authorization = header_value.ok()?;
    authorization.set_sensitive(true);
    let client = Client::builder()
        .https_only(!allow_plain)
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
        .ok()?;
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
        let parsed: Value = serde_json::from_slice(&raw).ok()?;
        let key_text = std::str::from_utf8(key).ok()?;
        let mut projected = Vec::new();
        project(&parsed, &binding.output.path, &mut projected)?;
        if projected.is_empty() {
            return None;
        }
        if projected.iter().any(|value| {
            value.as_str().map_or_else(
                || value.to_string().contains(key_text),
                |text| text.contains(key_text),
            )
        }) {
            return Some(json!({"status":"response-withheld"}));
        }
        Some(json!({"status":"ok","code":status,"field":binding.output.name,"values":projected}))
    }
    .await;
    raw.fill(0);
    black_box(&mut raw);
    Some(result.unwrap_or_else(|| json!({"status":"http-success-no-output","code":status})))
}

fn project<'a>(value: &'a Value, path: &[String], out: &mut Vec<&'a Value>) -> Option<()> {
    if let Some((part, tail)) = path.split_first() {
        if part == "*" {
            for item in value.as_array()? {
                project(item, tail, out)?;
            }
            return Some(());
        }
        return project(value.get(part)?, tail, out);
    }
    if (value.is_string() || value.is_number() || value.is_boolean() || value.is_null())
        && out.len() < 50
    {
        out.push(value);
        Some(())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
    };

    const KEY: &str = "synthetic-profile-key";

    fn binding(method: &str, header: &str, prefix: &str) -> String {
        json!({
            "id":"fixture", "url":"https://example.invalid/sample", "method":method,
            "auth":{"header":header,"prefix":prefix}, "fields":if method=="POST" {
                json!([{"name":"query","kind":"string","required":true}])
            } else { json!([]) },
            "output":{"name":"items","path":["answer","*","value"]}
        })
        .to_string()
    }

    #[test]
    fn model_cannot_supply_a_url_or_override_the_binding() {
        for request in [
            json!({"target":"fixture","url":"https://another.invalid/","body":{"query":"test"}}),
            json!({"target":"other","body":{"query":"test"}}),
            json!({"target":"fixture","body":{"password":"not-a-field"}}),
        ] {
            let meta = serde_json::to_vec(&request).unwrap();
            let mut frame = (meta.len() as u32).to_be_bytes().to_vec();
            frame.extend_from_slice(&meta);
            let mut out = Vec::new();
            run(
                &binding("POST", "authorization", "Bearer "),
                frame.as_slice(),
                &mut out,
            )
            .unwrap();
            assert_eq!(out, b"{\"status\":\"unavailable\"}\n");
        }
    }

    #[test]
    fn transports_have_distinct_methods_authentication_and_projected_fields() {
        for (method, header, prefix, status, returned, expected) in [
            (
                "POST",
                "authorization",
                "Bearer ",
                "200 OK",
                "sample",
                json!({"status":"ok","code":200,"field":"items","values":["sample"]}),
            ),
            (
                "GET",
                "x-api-key",
                "",
                "200 OK",
                "other",
                json!({"status":"ok","code":200,"field":"items","values":["other"]}),
            ),
            (
                "GET",
                "x-api-key",
                "",
                "200 OK",
                KEY,
                json!({"status":"response-withheld"}),
            ),
            (
                "POST",
                "authorization",
                "Bearer ",
                "204 No Content",
                "",
                json!({"status":"http-success-no-output","code":204}),
            ),
            (
                "GET",
                "x-api-key",
                "",
                "200 OK",
                "",
                json!({"status":"http-success-no-output","code":200}),
            ),
            (
                "GET",
                "x-api-key",
                "",
                "302 Found",
                KEY,
                json!({"status":"http-error","code":302}),
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(4)))
                    .unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut request = String::new();
                reader.read_line(&mut request).unwrap();
                assert!(request.starts_with(&format!("{method} /sample ")));
                let mut observed = false;
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    let (key, value) = line.trim_end().split_once(':').unwrap();
                    if key.eq_ignore_ascii_case(header) {
                        observed = value.trim() == format!("{prefix}{KEY}");
                    }
                    if key.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap();
                    }
                }
                assert!(observed);
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes).unwrap();
                if method == "POST" {
                    assert_eq!(
                        serde_json::from_slice::<Value>(&bytes).unwrap(),
                        json!({"query":"hello"})
                    );
                } else {
                    assert!(bytes.is_empty());
                }
                let body = if returned.is_empty() {
                    String::new()
                } else {
                    json!({"answer":[{"value":returned}], "private":KEY}).to_string()
                };
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nLocation: http://{addr}/other\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            });
            let launch: Binding = serde_json::from_str(&binding(method, header, prefix)).unwrap();
            let body = if method == "POST" {
                json!({"query":"hello"})
            } else {
                json!({})
            };
            let (_, method, name) = launch.prepare(&body).unwrap();
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let answer = runtime.block_on(send(
                Url::parse(&format!("http://{addr}/sample")).unwrap(),
                method,
                name,
                launch,
                body,
                KEY.as_bytes(),
                true,
            ));
            assert_eq!(answer, Some(expected));
            server.join().unwrap();
        }
    }
}
