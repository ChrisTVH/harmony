use super::{binding::Binding, session::serve, transport::send};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Url;
use serde_json::{Value, json};
use std::{
    io::Write,
    time::{Duration, Instant},
};
use std::{
    io::{BufRead, BufReader, Read},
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
            &super::transport::client(true).unwrap(),
        ));
        assert_eq!(answer, Some(expected));
        server.join().unwrap();
    }
}
