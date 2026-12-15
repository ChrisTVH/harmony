//! One HTTP operation from the operator's launch registry. The private frame
//! carries one credential, then ordered public bodies. No call can set the destination.
use crate::deadline::DeadlineFile;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, Method, Url, header, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    hint::black_box,
    io::{self, Read, Write},
    os::fd::AsFd,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    id: String,
    url: String,
    method: String,
    auth: Auth,
    fields: Vec<Field>,
    #[serde(default)]
    credential_lifetime: CredentialLifetime,
    output: Projection,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Auth {
    Header(HeaderAuth),
    Basic(BasicAuth),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HeaderAuth {
    header: String,
    prefix: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BasicAuth {
    #[serde(rename = "kind")]
    _kind: BasicKind,
    username: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum BasicKind {
    Basic,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum CredentialLifetime {
    #[default]
    Session,
    OneShot,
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
        let auth_name = self.auth.header()?;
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

struct Key(Vec<u8>);

impl Drop for Key {
    fn drop(&mut self) {
        self.0.fill(0);
        black_box(&mut self.0);
    }
}

impl Auth {
    fn header(&self) -> Option<header::HeaderName> {
        match self {
            Self::Header(auth) => {
                let name = header::HeaderName::from_bytes(auth.header.as_bytes()).ok()?;
                (matches!(
                    name.as_str(),
                    "authorization" | "x-api-key" | "api-key" | "x-auth-token"
                ) && auth.prefix.len() <= 48
                    && auth
                        .prefix
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-' | b'_')))
                .then_some(name)
            }
            Self::Basic(auth) => ((!auth.username.is_empty() && auth.username.len() <= 64)
                && auth.username.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'@' | b'+' | b'-')
                }))
            .then_some(header::AUTHORIZATION),
        }
    }

    fn credential(&self, key: &[u8]) -> Key {
        match self {
            Self::Header(auth) => {
                let mut bytes = auth.prefix.as_bytes().to_vec();
                bytes.extend_from_slice(key);
                Key(bytes)
            }
            Self::Basic(auth) => {
                let mut pair = Key(auth.username.as_bytes().to_vec());
                pair.0.push(b':');
                pair.0.extend_from_slice(key);
                let mut header = Key(vec![0; 6 + pair.0.len().div_ceil(3) * 4]);
                header.0[..6].copy_from_slice(b"Basic ");
                STANDARD
                    .encode_slice(&pair.0, &mut header.0[6..])
                    .expect("space for base64 encoding");
                header
            }
        }
    }
}

pub fn run(launch_binding: &str) -> io::Result<()> {
    let zero: libc::c_ulong = 0;
    // SAFETY: this dedicated process disables dumps before accepting any credential.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, zero, zero, zero, zero) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let ends = Instant::now() + Duration::from_secs(600);
    let input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let output = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return Ok(());
    };
    let mut output = DeadlineFile::new(output, ends)?;
    output.write_all(b"secret-api-ready\n")?;
    output.flush()?;
    let result = serve(
        launch_binding,
        DeadlineFile::new(input, ends)?,
        output,
        ends,
        |binding, (url, method, header), body, key, remaining| {
            runtime.block_on(async {
                tokio::time::timeout(
                    remaining,
                    send(url, method, header, binding, body, key, false),
                )
                .await
                .ok()?
            })
        },
    );
    runtime.shutdown_background();
    match result {
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::UnexpectedEof | io::ErrorKind::TimedOut | io::ErrorKind::BrokenPipe
            ) =>
        {
            Ok(())
        }
        result => result,
    }
}

fn serve(
    launch_binding: &str,
    mut input: impl Read,
    mut output: impl Write,
    ends: Instant,
    mut send: impl FnMut(
        &Binding,
        (Url, Method, header::HeaderName),
        Value,
        &[u8],
        Duration,
    ) -> Option<Value>,
) -> io::Result<()> {
    let Some(binding) = (launch_binding.len() <= 4096)
        .then(|| serde_json::from_str::<Binding>(launch_binding).ok())
        .flatten()
    else {
        return Ok(());
    };
    if binding.auth.header().is_none() {
        return Ok(());
    }
    let mut size = [0_u8; 2];
    input.read_exact(&mut size)?;
    let size = usize::from(u16::from_be_bytes(size));
    if !(1..=512).contains(&size) {
        return Ok(());
    }
    let mut key = Key(vec![0; size]);
    input.read_exact(&mut key.0)?;
    let valid = if matches!(binding.auth, Auth::Basic(_)) {
        std::str::from_utf8(&key.0).is_ok_and(|s| !s.chars().any(char::is_control))
    } else {
        key.0.iter().all(|b| (0x21..=0x7e).contains(b))
    };
    if !valid {
        return Ok(());
    }
    loop {
        let mut size = [0_u8; 4];
        match input.read_exact(&mut size) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            other => other?,
        }
        let size = u32::from_be_bytes(size) as usize;
        if !(1..=2048).contains(&size) {
            return Ok(());
        }
        let mut metadata = vec![0; size];
        input.read_exact(&mut metadata)?;
        let request = serde_json::from_slice::<Request>(&metadata)
            .ok()
            .filter(|request| {
                request.target == binding.id
                    && serde_json::to_vec(&request.body).is_ok_and(|body| body.len() <= 768)
            });
        let remaining = ends.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(());
        }
        let reply = request
            .and_then(|request| {
                send(
                    &binding,
                    binding.prepare(&request.body)?,
                    request.body,
                    &key.0,
                    remaining,
                )
            })
            .unwrap_or_else(|| json!({"status":"unavailable"}));
        let close = binding.credential_lifetime == CredentialLifetime::OneShot
            || matches!(
                reply["status"].as_str(),
                Some("response-withheld" | "unavailable")
            )
            || matches!(reply["code"].as_u64(), Some(401 | 403));
        if close {
            drop(key);
            writeln!(output, "{reply}")?;
            return output.flush();
        }
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
}

async fn send(
    url: Url,
    method: Method,
    name: header::HeaderName,
    binding: &Binding,
    body: Value,
    key: &[u8],
    loopback_fixture: bool,
) -> Option<Value> {
    let allow_plain = cfg!(test)
        && loopback_fixture
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1");
    let credential = binding.auth.credential(key);
    let mut authorization = header::HeaderValue::from_bytes(&credential.0).ok()?;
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
        let basic = matches!(binding.auth, Auth::Basic(_))
            .then(|| std::str::from_utf8(&credential.0[6..]).ok())
            .flatten();
        if projected.iter().any(|value| {
            let matches = |text: &str| {
                text.contains(key_text) || basic.is_some_and(|encoded| text.contains(encoded))
            };
            value
                .as_str()
                .map_or_else(|| matches(&value.to_string()), matches)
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
            "auth": if prefix == "Basic " { json!({"kind":"basic","username":"fixture-user"}) } else {
                json!({"header":header,"prefix":prefix})
            }, "fields":if method=="POST" {
                json!([{"name":"query","kind":"string","required":true}])
            } else { json!([]) },
            "output":{"name":"items","path":["answer","*","value"]}
        })
        .to_string()
    }

    fn private_frame(requests: &[Value]) -> Vec<u8> {
        let mut frame = (KEY.len() as u16).to_be_bytes().to_vec();
        frame.extend_from_slice(KEY.as_bytes());
        for request in requests {
            let bytes = serde_json::to_vec(request).unwrap();
            frame.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            frame.extend_from_slice(&bytes);
        }
        frame
    }

    #[test]
    fn a_private_session_reuses_one_input_and_stops_on_expiry_or_one_shot() {
        let regular = binding("POST", "authorization", "Bearer ");
        let mut one_shot: Value = serde_json::from_str(&regular).unwrap();
        one_shot["credential_lifetime"] = json!("one-shot");
        let request = json!({"target":"fixture","body":{"query":"test"}});
        let frame = private_frame(&[request.clone(), request]);
        for (launch, ttl, expected) in [
            (regular, Duration::from_secs(1), 2),
            (one_shot.to_string(), Duration::from_secs(1), 1),
            (
                binding("POST", "authorization", "Bearer "),
                Duration::ZERO,
                0,
            ),
        ] {
            let mut replies = Vec::new();
            let mut calls = 0;
            serve(
                &launch,
                frame.as_slice(),
                &mut replies,
                Instant::now() + ttl,
                |_, _, _, key, _| {
                    assert_eq!(key, KEY.as_bytes());
                    calls += 1;
                    Some(json!({"status":"ok"}))
                },
            )
            .unwrap();
            assert_eq!(calls, expected);
            assert_eq!(
                replies.iter().filter(|&&byte| byte == b'\n').count(),
                expected
            );
            assert!(!String::from_utf8(replies).unwrap().contains(KEY));
        }
    }

    #[test]
    fn model_cannot_supply_a_url_or_override_the_binding() {
        for request in [
            json!({"target":"fixture","url":"https://another.invalid/","body":{"query":"test"}}),
            json!({"target":"other","body":{"query":"test"}}),
            json!({"target":"fixture","body":{"password":"not-a-field"}}),
        ] {
            let mut frame = private_frame(&[request]);
            let mut out = Vec::new();
            serve(
                &binding("POST", "authorization", "Bearer "),
                frame.as_slice(),
                &mut out,
                Instant::now() + Duration::from_secs(1),
                |_, _, _, _, _| panic!("invalid request was sent"),
            )
            .unwrap();
            frame.fill(0);
            assert_eq!(out, b"{\"status\":\"unavailable\"}\n");
        }
    }

    #[test]
    fn an_authentication_rejection_ends_the_private_session() {
        let request = json!({"target":"fixture","body":{"query":"test"}});
        let frame = private_frame(&[request.clone(), request]);
        let mut calls = 0;
        let mut replies = Vec::new();
        serve(
            &binding("POST", "authorization", "Bearer "),
            frame.as_slice(),
            &mut replies,
            Instant::now() + Duration::from_secs(1),
            |_, _, _, _, _| {
                calls += 1;
                Some(json!({"status":"http-error","code":401}))
            },
        )
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(replies, b"{\"code\":401,\"status\":\"http-error\"}\n");
    }

    #[test]
    fn transports_have_distinct_methods_authentication_and_projected_fields() {
        let basic_password = STANDARD.encode(format!("fixture-user:{KEY}"));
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
                "Basic ",
                "200 OK",
                "basic fixture",
                json!({"status":"ok","code":200,"field":"items","values":["basic fixture"]}),
            ),
            (
                "POST",
                "authorization",
                "Basic ",
                "200 OK",
                basic_password.as_str(),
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
            let returned = returned.to_owned();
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
                        let expected = if prefix == "Basic " {
                            format!("Basic {}", STANDARD.encode(format!("fixture-user:{KEY}")))
                        } else {
                            format!("{prefix}{KEY}")
                        };
                        observed = value.trim() == expected;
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
                &launch,
                body,
                KEY.as_bytes(),
                true,
            ));
            assert_eq!(answer, Some(expected));
            server.join().unwrap();
        }
    }
}
