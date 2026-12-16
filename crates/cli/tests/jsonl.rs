use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

#[test]
fn serves_discovery_errors_and_status_over_one_stream() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        concat!(
            "{\"id\":\"discover\",\"version\":1,\"operation\":\"capabilities\"}\n",
            "invalid JSON\n",
            "{\"id\":\"future\",\"version\":2,\"operation\":\"status\"}\n",
            "{\"id\":\"unknown\",\"version\":1,\"operation\":\"unknown\"}\n",
            "{\"id\":\"check\",\"version\":1,\"operation\":\"status\"}"
        )
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let responses: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(responses.len(), 5);
    assert_eq!(responses[0]["id"], "discover");
    assert_eq!(
        responses[0]["result"]["operations"][1]["operation"],
        "status"
    );
    assert_eq!(responses[1]["error"]["code"], "invalid_request");
    assert_eq!(responses[2]["error"]["code"], "unsupported_version");
    assert_eq!(responses[3]["error"]["code"], "unknown_operation");
    assert_eq!(responses[4]["id"], "check");
    assert_eq!(responses[4]["result"]["ready"], true);
}

#[test]
fn accepts_optional_params() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            concat!(
                "{\"id\":\"future\",\"version\":2,\"operation\":\"status\",\"params\":{}}\n",
                "{\"id\":\"params\",\"version\":1,\"operation\":\"status\",\"params\":null}\n",
            )
            .as_bytes(),
        )
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let responses = responses(&output.stdout);
    assert_eq!(responses.len(), 2);
    assert_eq!(
        responses[0],
        serde_json::json!({"id":"future","status":"error","error":{"code":"unsupported_version","message":"Unsupported protocol version."}})
    );
    assert_eq!(responses[1]["id"], "params");
    assert_eq!(responses[1]["result"]["ready"], true);
}

#[test]
fn recovers_after_non_utf8_input() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"\xff\n{\"id\":\"ok\",\"version\":1,\"operation\":\"status\"}")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let responses = responses(&output.stdout);
    assert_eq!(responses.len(), 2);
    assert_eq!(
        responses[0],
        serde_json::json!({"id":null,"status":"error","error":{"code":"invalid_request","message":"Expected a JSONL request."}})
    );
    assert_eq!(responses[1]["id"], "ok");
    assert_eq!(responses[1]["result"]["ready"], true);
}

#[test]
fn discovers_search_and_enforces_local_policy_without_network() {
    let mut child = Command::new("env")
        .args(["-i", env!("CARGO_BIN_EXE_harmony")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(concat!(
        "{\"id\":\"cap\",\"version\":1,\"operation\":\"capabilities\"}\n",
        "{\"id\":\"list\",\"version\":1,\"operation\":\"websearch.providers\"}\n",
        "{\"id\":\"blank\",\"version\":1,\"operation\":\"websearch.query\",\"params\":{\"query\":\"   \"}}\n",
        "{\"id\":\"bad\",\"version\":1,\"operation\":\"websearch.query\",\"params\":{\"query\":\"rust\",\"endpoint\":\"https://example.org\"}}\n",
        "{\"id\":\"off\",\"version\":1,\"operation\":\"websearch.query\",\"params\":{\"query\":\"rust\",\"provider\":\"firecrawl\"}}\n",
    ).as_bytes()).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let items = responses(&output.stdout);
    assert_eq!(items.len(), 5);
    assert_eq!(
        items[0]["result"]["operations"][3]["permissions"],
        serde_json::json!(["network"])
    );
    assert_eq!(items[1]["id"], "list");
    assert_eq!(
        items[1]["result"]["providers"][0],
        serde_json::json!({"id":"firecrawl","name":"Firecrawl","state":"disabled"})
    );
    for (item, id, code) in [
        (&items[2], "blank", "invalid_request"),
        (&items[3], "bad", "invalid_request"),
        (&items[4], "off", "search_disabled"),
    ] {
        assert_eq!(item["id"], id);
        assert_eq!(item["status"], "error");
        assert_eq!(item["error"]["code"], code);
    }
}

#[test]
fn a_tinyfish_key_without_cost_opt_in_cannot_enable_network() {
    let sentinel = "fixture-key-not-a-real-secret";
    let mut child = Command::new("env")
        .args([
            "-i",
            "HARMONY_WEBSEARCH_MODE=tinyfish",
            &format!("HARMONY_TINYFISH_API_KEY={sentinel}"),
            env!("CARGO_BIN_EXE_harmony"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(concat!(
        "{\"id\":\"list\",\"version\":1,\"operation\":\"websearch.providers\"}\n",
        "{\"id\":\"blocked\",\"version\":1,\"operation\":\"websearch.query\",\"params\":{\"query\":\"fixture\"}}\n",
    ).as_bytes()).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    assert!(!String::from_utf8_lossy(&output.stdout).contains(sentinel));
    let items = responses(&output.stdout);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], "list");
    assert_eq!(
        items[0]["result"]["providers"][1],
        serde_json::json!({"id":"tinyfish","name":"TinyFish","state":"disabled"})
    );
    assert_eq!(items[1]["id"], "blocked");
    assert_eq!(items[1]["error"]["code"], "provider_not_available");
}

fn responses(stdout: &[u8]) -> Vec<Value> {
    std::str::from_utf8(stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn accepts_the_byte_limit_and_recovers_after_an_oversized_request() {
    const LIMIT: usize = 64 * 1024;
    let status = br#"{"id":"boundary","version":1,"operation":"status"}"#;
    let mut input = status.to_vec();
    input.resize(LIMIT, b' ');
    input.push(b'\n');
    input.extend_from_slice(status);
    input.resize(2 * LIMIT + 2, b' ');
    input.push(b'\n');
    input.extend_from_slice(status);

    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let items = responses(&output.stdout);
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["id"], "boundary");
    assert_eq!(items[0]["status"], "ok");
    assert_eq!(items[1]["id"], Value::Null);
    assert_eq!(items[1]["error"]["code"], "invalid_request");
    assert_eq!(items[2], items[0]);
}

#[test]
fn private_operator_modes_are_not_tool_operations() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_remove("HARMONY_PERMISSION_RULES")
        .env_remove("HARMONY_DISCOVERY_SCOPE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let private_modes = [
        "goal",
        "goal.scope",
        "--operator-goals",
        "--operator-memory",
        "--operator-bind-memory-project",
        "--operator-memory-project",
        "--operator-memory-project-preferences",
        "--operator-preferences",
        "--operator-init-preferences",
        "--operator-secret-probe",
        "--operator-secret-ssh",
        "--operator-secret-ssh-scoped-session",
        "--operator-secret-api-session",
        "--operator-secret-sudo-diagnostic",
    ];
    {
        let mut input = child.stdin.take().unwrap();
        for operation in std::iter::once("capabilities").chain(private_modes) {
            writeln!(
                input,
                "{}",
                serde_json::json!({"id":operation,"version":1,"operation":operation})
            )
            .unwrap();
        }
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let frames = responses(&output.stdout);
    let capabilities = frames[0]["result"]["operations"].as_array().unwrap();
    assert_eq!(frames.len(), private_modes.len() + 1);
    for (operation, response) in private_modes.into_iter().zip(&frames[1..]) {
        assert!(
            !capabilities
                .iter()
                .any(|entry| entry["operation"] == operation)
        );
        assert_eq!(response["id"], operation);
        assert_eq!(response["error"]["code"], "unknown_operation");
    }
}
