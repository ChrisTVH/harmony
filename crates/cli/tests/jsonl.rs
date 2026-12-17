use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

#[test]
fn explicit_help_explains_pi_and_contains_a_valid_jsonl_example() {
    for flag in ["--help", "-h"] {
        let output = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .arg(flag)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        let help = String::from_utf8(output.stdout).unwrap();
        assert!(help.contains("Pi") && help.contains("JSON Lines"));
        let request = help
            .lines()
            .find_map(|line| {
                line.split_once("'{")
                    .and_then(|(_, value)| value.split_once("}'"))
            })
            .map(|(value, _)| format!("{{{value}}}"))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&request).unwrap()["operation"],
            "status"
        );
    }
}

#[test]
fn redirected_empty_input_does_not_print_interactive_help() {
    let output = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stdout.is_empty() && output.stderr.is_empty());
}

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

#[cfg(target_os = "linux")]
#[test]
fn websearch_uses_separate_operator_keys_without_exposing_them_to_tools() {
    use std::{fs, time::SystemTime};

    let home = std::env::temp_dir().join(format!(
        "harmony-cli-web-keys-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&home).unwrap();
    let initialized = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_clear()
        .env("HOME", &home)
        .arg("--operator-init-websearch-keys")
        .output()
        .unwrap();
    assert!(initialized.status.success());
    assert!(initialized.stdout.is_empty());
    let key_file = home.join(".pi/harmony/websearch-keys.toml");
    fs::write(
        &key_file,
        concat!(
            "exa = \"fixture-exa-private\"\n",
            "parallel = \"fixture-parallel-private\"\n",
            "tavily = \"fixture-tavily-private\"\n",
            "tinyfish = \"fixture-tinyfish-private\"\n",
            "firecrawl = \"fixture-firecrawl-private\"\n",
        ),
    )
    .unwrap();
    let run = |home: &std::path::Path, mode: &str, cost: &str| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .env_clear()
            .env("HOME", home)
            .env("HARMONY_WEBSEARCH_MODE", mode)
            .env(
                "HARMONY_WEBSEARCH_ORDER",
                "exa,parallel,tavily,firecrawl,tinyfish",
            )
            .env("HARMONY_WEBSEARCH_ALLOW_TINYFISH_COST", cost)
            .env(
                "HARMONY_TINYFISH_API_KEY",
                "old-environment-private-fixture",
            )
            .env("HARMONY_TERMINAL_ROOT", home)
            .env("HARMONY_TERMINAL_TRUSTED", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(concat!(
            "{\"id\":\"list\",\"version\":1,\"operation\":\"websearch.providers\"}\n",
            "{\"id\":\"terminal\",\"version\":1,\"operation\":\"terminal.status\",\"params\":{}}\n",
        ).as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        assert!(out.stderr.is_empty());
        assert!(!String::from_utf8_lossy(&out.stdout).contains("-private"));
        responses(&out.stdout)
    };
    let found = run(&home, "auto", "0");
    let providers = found[0]["result"]["providers"].as_array().unwrap();
    assert_eq!(
        providers
            .iter()
            .filter(|entry| entry["state"] == "available")
            .count(),
        4
    );
    assert_eq!(
        providers
            .iter()
            .find(|entry| entry["id"] == "tinyfish")
            .unwrap()["state"],
        "disabled"
    );
    assert_eq!(found[1]["error"]["code"], "terminal_requires_isolation");

    let allowed = run(&home, "auto", "1");
    assert!(
        allowed[0]["result"]["providers"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["id"] != "codex")
            .all(|entry| entry["state"] == "available")
    );
    fs::remove_file(key_file).unwrap();
    let without = run(&home, "tinyfish", "1");
    assert_eq!(
        without[0]["result"]["providers"][1]["state"],
        "not_configured"
    );
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn unknown_or_extra_arguments_never_start_a_server_or_echo_input() {
    for args in [
        &["--unknown-fixture"][..],
        &["--help", "fixture"],
        &["--operator-goals", "fixture"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .env_clear()
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("fixture"));
    }
}

#[test]
fn no_argument_and_check_routes_validate_parameters_and_keep_the_stream_open() {
    use serde_json::json;
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for (id, op, params) in [
        ("cap", "capabilities", json!({"extra":true})),
        ("not-empty", "status", json!([])),
        (
            "positional",
            "checks.json_syntax",
            json!(["private-test-marker"]),
        ),
        ("valid", "checks.json_syntax", json!({"text":"{}"})),
        ("invalid", "checks.json_syntax", json!({"text":"["})),
        ("empty", "status", json!({})),
    ] {
        writeln!(
            input,
            "{}",
            json!({"id":id,"version":1,"operation":op,"params":params})
        )
        .unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(!String::from_utf8_lossy(&output.stdout).contains("private-test-marker"));
    let frames = responses(&output.stdout);
    assert_eq!(frames.len(), 6);
    for frame in &frames[..3] {
        assert_eq!(frame["error"]["code"], "invalid_request");
    }
    assert_eq!(frames[3]["result"], json!({"status":"valid"}));
    assert_eq!(frames[4]["result"], json!({"status":"invalid"}));
    assert_eq!(frames[5]["result"]["ready"], true);
}
