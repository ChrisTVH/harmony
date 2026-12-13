use serde_json::{Value, json};
use std::{
    io::Write,
    process::{Command, Stdio},
};

fn invoke(enabled: bool, operation: &str, url: &str) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_clear()
        .env("HARMONY_WEBFETCH_ENABLED", if enabled { "1" } else { "0" })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        json!({
            "id":"fetch","version": 1,"operation":operation,"params":{"url":url}
        })
    )
    .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    serde_json::from_slice(&result.stdout).unwrap()
}

#[test]
fn fetch_and_preflight_default_to_no_outbound_access() {
    for operation in ["webfetch.prepare", "webfetch.get"] {
        let disabled = invoke(false, operation, "https://example.org/");
        assert_eq!(disabled["error"]["code"], "fetch_disabled");
    }
    let prepared = invoke(true, "webfetch.prepare", "https://EXAMPLE.org/guide#part");
    assert_eq!(prepared["result"]["url"], "https://example.org/guide");
    assert_eq!(
        invoke(true, "webfetch.get", "https://127.0.0.1/")["error"]["code"],
        "invalid_url"
    );
}
