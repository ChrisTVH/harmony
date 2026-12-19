#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdout, Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

struct Fixture {
    root: std::path::PathBuf,
    child: Child,
    output: BufReader<ChildStdout>,
}

impl Fixture {
    fn new(enabled: bool) -> Self {
        Self::with_policy(enabled, None)
    }

    fn with_policy(enabled: bool, policy: Option<&str>) -> Self {
        Self::with_profile(enabled, policy, None)
    }

    fn with_profile(enabled: bool, policy: Option<&str>, profile: Option<(&str, &str)>) -> Self {
        Self::with_toolchain(enabled, policy, profile, None)
    }

    fn with_toolchain(
        enabled: bool,
        policy: Option<&str>,
        profile: Option<(&str, &str)>,
        toolchain: Option<&str>,
    ) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "harmony-terminal-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        let mut command = if profile.is_some_and(|(mode, _)| mode == "isolated") {
            let source = root.join(".descriptor-fixture");
            fs::write(&source, "synthetic file descriptor data").unwrap();
            let mut command = Command::new("/bin/sh");
            command
                .args([
                    "-c",
                    "exec 9<\"$2\"; exec \"$1\"",
                    "fixture",
                    env!("CARGO_BIN_EXE_harmony"),
                ])
                .arg(source);
            command
        } else {
            Command::new(env!("CARGO_BIN_EXE_harmony"))
        };
        for name in [
            "HARMONY_PERMISSION_RULES",
            "HARMONY_TERMINAL_MODE",
            "HARMONY_TERMINAL_FILES",
            "HARMONY_TERMINAL_TOOLCHAIN",
        ] {
            command.env_remove(name);
        }
        if let Some((mode, files)) = profile {
            command
                .env("HARMONY_TERMINAL_MODE", mode)
                .env("HARMONY_TERMINAL_FILES", files);
        }
        if let Some(toolchain) = toolchain {
            command.env("HARMONY_TERMINAL_TOOLCHAIN", toolchain);
        }
        if let Some(policy) = policy {
            command.env("HARMONY_PERMISSION_RULES", policy);
        }
        let mut child = command
            .env("HOME", &root)
            .env("HARMONY_TERMINAL_TRUSTED", if enabled { "1" } else { "0" })
            .env("HARMONY_TERMINAL_ROOT", &root)
            .env("HARMONY_TEST_SECRET", "do-not-inherit")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self {
            root,
            child,
            output,
        }
    }

    fn call(&mut self, op: &str, params: Value) -> Value {
        let input = self.child.stdin.as_mut().unwrap();
        writeln!(
            input,
            "{}",
            json!({"id":"test","version":1,"operation":op,"params":params})
        )
        .unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        assert!(line.len() <= 65537);
        let response: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(response["id"], "test");
        if response["status"] == "ok" {
            response["result"].clone()
        } else {
            response
        }
    }

    fn exec(&mut self, params: Value) -> Value {
        self.call("terminal.exec_command", params)
    }

    fn input(&mut self, params: Value) -> Value {
        self.call("terminal.write_stdin", params)
    }

    fn shutdown(&mut self) {
        self.child.stdin.take();
        assert!(self.child.wait().unwrap().success());
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.shutdown();
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn opt_in_and_workdir_are_enforced() {
    let outside = Fixture::new(false);
    let mut disabled = Fixture::new(false);
    assert_eq!(
        disabled.exec(json!({"command":"true"}))["error"]["code"],
        "terminal_disabled"
    );
    let mut enabled = Fixture::new(true);
    for dir in [outside.root.clone(), "../".into()] {
        assert_eq!(
            enabled.exec(json!({"command":"true","workdir":dir}))["error"]["code"],
            "invalid_request"
        );
    }
    assert_eq!(
        enabled.exec(json!({"command":"printf '%s' \"${HARMONY_TEST_SECRET-unset}\""}))["output"],
        "unset"
    );
}

#[test]
fn reuses_the_process_with_pipes_and_with_a_real_pty() {
    for tty in [false, true] {
        let mut client = Fixture::new(true);
        let result = client.exec(json!({
            "command": "if test -t 0; then echo PTY; else echo PIPE; fi; IFS= read -r line; printf 'received:%s' \"$line\"; exit 7",
            "tty":tty, "wait_ms":150
        }));
        assert_eq!(result["state"], "running");
        assert!(
            result["output"]
                .as_str()
                .unwrap()
                .contains(if tty { "PTY" } else { "PIPE" })
        );
        let id = &result["session_id"];
        assert_eq!(
            client.input(json!({"session_id":id,"wait_ms":0}))["output"],
            ""
        );
        let done = client.input(json!({"session_id":id,"chars":"héllo\n","wait_ms":500}));
        assert_eq!(done["session_id"], *id);
        assert_eq!(done["state"], "exited");
        assert_eq!(done["bytes_written"], 7);
        assert_eq!(done["exit_code"], 7);
        assert!(done["output"].as_str().unwrap().contains("received:héllo"));
        assert_eq!(client.input(json!({"session_id":id}))["output"], "");
    }
}

#[test]
fn supports_eof_cancel_and_timeout_without_another_request() {
    let mut client = Fixture::new(true);
    let cat = client.exec(json!({"command":"cat; echo eof"}));
    let done = client.input(json!({"session_id":cat["session_id"], "action":"eof", "wait_ms":500}));
    assert_eq!(done["output"], "eof\n");
    let sleep = client.exec(json!({"command":"sleep 30","wait_ms":0}));
    let done = client.input(json!({"session_id":sleep["session_id"],"action":"cancel"}));
    assert_eq!(done["state"], "cancelled");
    assert_eq!(done["signal"], 9);
    let sleep = client.exec(json!({"command":"sleep 30","wait_ms":0,"timeout_ms":50}));
    std::thread::sleep(Duration::from_millis(150));
    let done = client.input(json!({"session_id":sleep["session_id"]}));
    assert_eq!(done["state"], "timed_out");
    assert_eq!(done["signal"], 9);
}

#[test]
fn output_is_bounded_and_shutdown_cancels_commands() {
    let mut client = Fixture::new(true);
    let result = client.exec(json!({"command":"head -c 120000 /dev/zero","wait_ms":1000}));
    assert_eq!(result["state"], "exited");
    assert!(result["more_output"].as_bool().unwrap());
    assert!(result["dropped_bytes"].as_u64().unwrap() > 0);
    let running = client.exec(json!({"command":"echo $$; sleep 30","wait_ms":200}));
    let pid = running["output"]
        .as_str()
        .unwrap()
        .trim()
        .parse::<u32>()
        .unwrap();
    client.shutdown();
    assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
}

#[test]
fn prepared_terminal_commands_run_once_in_the_reviewed_directory() {
    let mut client = Fixture::new(true);
    let child_dir = client.root.join("nested");
    fs::create_dir(&child_dir).unwrap();
    let review = client.call(
        "terminal.prepare",
        json!({
            "command": "pwd; printf done > marker",
            "workdir": "nested",
            "wait_ms": 500
        }),
    );
    assert!(!child_dir.join("marker").exists());
    assert_eq!(review["cwd"], child_dir.to_str().unwrap());
    let ticket = &review["ticket"];
    assert_eq!(
        client.call("terminal.check_prepared", json!({"ticket":ticket})),
        json!({"checked": true})
    );
    assert!(!child_dir.join("marker").exists());
    let done = client.call("terminal.exec_prepared", json!({"ticket":ticket}));
    assert_eq!(done["output"], format!("{}\n", child_dir.display()));
    assert_eq!(fs::read(child_dir.join("marker")).unwrap(), b"done");
    let reused = client.call("terminal.exec_prepared", json!({"ticket":ticket}));
    assert_eq!(reused["error"]["code"], "terminal_stale_review");

    let review = client.call(
        "terminal.prepare",
        json!({"command":"true","workdir":"nested"}),
    );
    let discarded = client.call(
        "terminal.discard_prepared",
        json!({"ticket":review["ticket"]}),
    );
    assert_eq!(discarded["discarded"], true);
    let result = client.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}));
    assert_eq!(result["error"]["code"], "terminal_stale_review");
}

#[test]
fn status_reports_completion_without_reading_or_consuming_output() {
    let mut fixture = Fixture::new(true);
    let running = fixture.exec(json!({
        "command": "printf first; sleep 0.1; printf second; exit 7",
        "wait_ms": 0, "timeout_ms": 5000
    }));
    let id = running["session_id"].as_str().unwrap();
    let mut status = Value::Null;
    for _ in 0..100 {
        status = fixture.call("terminal.status", json!({"session_id":id}));
        assert!(status.get("output").is_none());
        if status["state"] == "exited" {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        status,
        json!({"session_id":id,"state":"exited","exit_code":7,"signal":null})
    );
    assert_eq!(
        format!(
            "{}{}",
            running["output"].as_str().unwrap(),
            fixture.input(json!({"session_id":id,"wait_ms":1000}))["output"]
                .as_str()
                .unwrap()
        ),
        "firstsecond"
    );
    assert_eq!(
        fixture.exec(json!({"command":"exit 0","wait_ms":1001}))["error"]["code"],
        "invalid_request"
    );
}

#[test]
fn operator_stop_checks_cancel_and_does_not_consume_output() {
    let command = json!({"command":"printf retained; sleep 15","wait_ms":0});
    let mut denied = Fixture::with_policy(
        true,
        Some(r#"{"rules":[{"action":"terminal.cancel","resource":"*","effect":"deny"}]}"#),
    );
    let started = denied.exec(command.clone());
    assert_eq!(
        denied.call("terminal.stop", json!({"session_id":started["session_id"]}))["error"]["code"],
        "permission_denied"
    );

    let mut fixture = Fixture::new(true);
    let started = fixture.exec(command);
    let id = started["session_id"].as_str().unwrap();
    let first = fixture.input(json!({"session_id":id,"wait_ms":100}));
    let stopped = fixture.call("terminal.stop", json!({"session_id":id}));
    assert_eq!(stopped["output_redacted"], true);
    assert!(stopped.get("output").is_none());
    assert!(stopped.get("exit_code").is_none());
    let result = fixture.input(json!({"session_id":id,"wait_ms":500}));
    assert_eq!(result["state"], "cancelled");
    let output: String = [&started, &first, &result]
        .into_iter()
        .map(|item| item["output"].as_str().unwrap())
        .collect();
    assert_eq!(output, "retained");

    let mut fixture = Fixture::with_policy(
        true,
        Some(r#"{"rules":[{"action":"terminal.observe","resource":"*","effect":"deny"}]}"#),
    );
    let started = fixture.exec(json!({"command":"sleep 15","wait_ms":0}));
    let stopped = fixture.call("terminal.stop", json!({"session_id":started["session_id"]}));
    assert!(matches!(
        stopped["state"].as_str(),
        Some("stopping" | "cancelled")
    ));
    assert_eq!(stopped["output_redacted"], true);
}

#[test]
fn can_cancel_a_session_without_observing_its_output() {
    let mut fixture = Fixture::with_policy(
        true,
        Some(r#"{"rules":[{"action":"terminal.observe","resource":"*","effect":"deny"}]}"#),
    );
    let started = fixture.exec(json!({"command":"printf fixture-output; sleep 15","wait_ms":100}));
    assert_eq!(started["output_redacted"], true);
    assert!(started.get("output").is_none());
    let id = started["session_id"].as_str().unwrap();
    assert_eq!(
        fixture.input(json!({"session_id":id}))["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        fixture.call("terminal.status", json!({"session_id":id}))["error"]["code"],
        "permission_denied"
    );
    let stopped = fixture.input(json!({"session_id":id,"action":"cancel","wait_ms":500}));
    assert_eq!(stopped["state"], "cancelled");
    assert_eq!(stopped["output_redacted"], true);
    assert!(stopped.get("output").is_none());
}

#[test]
fn isolated_selection_rejects_invalid_or_secret_paths_without_trusted_fallback() {
    for (mode, files) in [
        ("invalid-mode", "[]"),
        ("isolated", "null"),
        ("isolated", r#"[".env"]"#),
        ("isolated", r#"["dir/.git/config"]"#),
        ("isolated", r#"["api.KEY"]"#),
        ("isolated", r#"["auth.json"]"#),
        ("isolated", r#"["../outside"]"#),
        ("isolated", r#"["a//b"]"#),
        ("isolated", r#"["one", "one/child"]"#),
    ] {
        let mut fixture = Fixture::with_profile(true, None, Some((mode, files)));
        let result = fixture.exec(json!({"command": "touch host-marker"}));
        assert_eq!(result["error"]["code"], "terminal_disabled");
        assert!(!fixture.root.join("host-marker").exists());
    }
}

#[test]
fn isolated_snapshot_obeys_backend_read_denial_before_opening_paths() {
    let rules = r#"{"rules":[{"action":"read","resource":"*","effect":"deny"}]}"#;
    let mut fixture =
        Fixture::with_profile(true, Some(rules), Some(("isolated", r#"["note.txt"]"#)));
    let result = fixture.call("terminal.prepare", json!({"command":"cat note.txt"}));
    assert_eq!(result["error"]["code"], "permission_denied", "{result}");
}

#[test]
fn isolated_exec_drops_inherited_file_descriptors() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return; // The real Pi integration also requires Bubblewrap on Linux.
    }
    let mut fixture = Fixture::with_profile(true, None, Some(("isolated", "[]")));
    let result = fixture.exec(json!({
        "command": "! (read -r value <&9) 2>/dev/null && printf clean",
        "shell": "bash",
        "wait_ms": 750
    }));
    assert_eq!(result["exit_code"], 0, "{result}");
    assert_eq!(result["output"], "clean");
}

#[test]
fn named_profile_can_review_isolated_commands_but_not_trusted_shells() {
    let rules = r#"{"profile":"primary","profiles":{"primary":[
        {"action":"terminal.exec","resource":"printf ok","effect":"allow"},
        {"action":"terminal.observe","resource":"*","effect":"allow"}
    ]}}"#;
    let mut trusted = Fixture::with_policy(true, Some(rules));
    let denied = trusted.call("terminal.prepare", json!({"command":"printf ok"}));
    assert_eq!(denied["error"]["code"], "permission_denied", "{denied}");
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let mut isolated = Fixture::with_profile(true, Some(rules), Some(("isolated", "[]")));
    let denied = isolated.call("terminal.prepare", json!({"command":"printf wrong"}));
    assert_eq!(denied["error"]["code"], "permission_denied");
    let review = isolated.call(
        "terminal.prepare",
        json!({"command":"printf ok","wait_ms":750}),
    );
    assert_eq!(review["isolation"]["mode"], "bubblewrap-v1", "{review}");
    assert_eq!(
        review["isolation"]["scratch"],
        json!({"path": "/tmp/harmony", "tmpfs_bytes": 32 * 1024 * 1024}),
    );
    let ticket = json!({"ticket":review["ticket"]});
    for _ in 0..2 {
        assert_eq!(
            isolated.call("terminal.check_prepared", ticket.clone()),
            json!({"checked": true})
        );
    }
    let result = isolated.call("terminal.exec_prepared", ticket.clone());
    assert_eq!(result["output"], "ok", "{result}");
    let stale = isolated.call("terminal.check_prepared", ticket);
    assert_eq!(stale["error"]["code"], "terminal_stale_review");
}

#[test]
fn unobserved_foreground_wait_returns_only_after_isolated_command_finishes() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let rules = r#"{"profile":"primary","profiles":{"primary":[
        {"action":"terminal.exec","resource":"*","effect":"allow"},
        {"action":"terminal.observe","resource":"*","effect":"deny"}
    ]}}"#;
    let mut fixture = Fixture::with_profile(true, Some(rules), Some(("isolated", "[]")));
    let review = fixture.call(
        "terminal.prepare",
        json!({
            "command":"sleep 0.3; printf local-fixture", "wait_ms":0, "timeout_ms":1_500
        }),
    );
    let done = fixture.call(
        "terminal.exec_prepared",
        json!({
            "ticket": review["ticket"], "wait_without_output": true
        }),
    );
    assert_eq!(done["state"], "exited", "{done}");
    assert_eq!(done["output_redacted"], true);
    assert!(done.get("output").is_none());
    assert!(done.get("exit_code").is_none());
}

#[test]
fn unobserved_foreground_wait_rejects_trusted_commands_before_start() {
    let mut fixture = Fixture::new(true);
    let review = fixture.call(
        "terminal.prepare",
        json!({
            "command":"printf local-fixture > should-not-exist", "wait_ms":0, "timeout_ms":1_500
        }),
    );
    let result = fixture.call(
        "terminal.exec_prepared",
        json!({
            "ticket": review["ticket"], "wait_without_output": true
        }),
    );
    assert_eq!(result["error"]["code"], "invalid_request", "{result}");
    assert!(!fixture.root.join("should-not-exist").exists());
}

#[test]
fn scratch_inputs_are_sealed_and_require_an_isolated_prepared_command() {
    let inputs = json!([{"path":"data/test.txt","text":"abc"}]);
    let mut trusted = Fixture::new(true);
    let request = json!({
        "command":"cat /tmp/harmony/inputs/data/test.txt",
        "wait_ms":750,
        "scratch_inputs":inputs,
    });
    assert_eq!(
        trusted.call("terminal.prepare", request.clone())["status"],
        "error"
    );
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let mut isolated = Fixture::with_profile(true, None, Some(("isolated", "[]")));
    assert_eq!(
        isolated.call("terminal.exec_command", request.clone())["status"],
        "error"
    );
    let review = isolated.call("terminal.prepare", request);
    assert_eq!(review["review_required"], true, "{review}");
    assert_eq!(
        review["isolation"]["imports"],
        json!([{"path":"data/test.txt","bytes":3,
            "sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}]),
    );
    let result = isolated.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}));
    assert_eq!(result["output"], "abc", "{result}");
}

#[test]
fn stdout_capture_is_bounded_success_only_and_single_use() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let mut isolated = Fixture::with_profile(true, None, Some(("isolated", "[]")));
    for (command, expected) in [
        ("printf fixture; printf diagnostic >&2", "ready"),
        ("printf partial; exit 2", "unsuccessful"),
        ("printf '%8193s' ''", "oversized"),
        ("printf '\\377'", "invalid_text"),
    ] {
        let request = json!({
            "command":command,"capture_stdout":true,"timeout_ms":1000,"wait_ms":750
        });
        assert_eq!(
            isolated.call("terminal.exec_command", request.clone())["status"],
            "error"
        );
        let review = isolated.call("terminal.prepare", request);
        assert_eq!(review["review_required"], true, "{review}");
        assert_eq!(review["isolation"]["stdout_capture"], true, "{review}");
        let mut result =
            isolated.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}));
        let id = result["session_id"].as_str().unwrap().to_owned();
        while matches!(result["state"].as_str(), Some("running" | "stopping")) {
            result = isolated.call(
                "terminal.write_stdin",
                json!({"session_id":id,"wait_ms":750}),
            );
        }
        let artifact = isolated.call("terminal.take_stdout", json!({"session_id":id}));
        assert_eq!(artifact["status"], expected, "{artifact}");
        if expected == "ready" {
            assert_eq!(artifact["text"], "fixture", "{artifact}");
        } else {
            assert!(artifact.get("text").is_none(), "{artifact}");
        }
        assert_eq!(
            isolated.call("terminal.take_stdout", json!({"session_id":id}))["status"],
            "unavailable"
        );
    }
}

#[test]
fn stdout_capture_obeys_observation_denial_and_cancellation() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let mut denied = Fixture::with_profile(
        true,
        Some(r#"{"rules":[{"action":"terminal.observe","resource":"*","effect":"deny"}]}"#),
        Some(("isolated", "[]")),
    );
    let review = denied.call(
        "terminal.prepare",
        json!({"command":"printf private","capture_stdout":true,"timeout_ms":1000,"wait_ms":750}),
    );
    let started = denied.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}));
    assert_eq!(started["output_redacted"], true, "{started}");
    let response = denied.call(
        "terminal.take_stdout",
        json!({"session_id":started["session_id"]}),
    );
    assert_eq!(response["error"]["code"], "permission_denied", "{response}");
    assert!(response.get("text").is_none());

    let mut fixture = Fixture::with_profile(true, None, Some(("isolated", "[]")));
    let review = fixture.call(
        "terminal.prepare",
        json!({"command":"printf partial; sleep 5","capture_stdout":true,"timeout_ms":8000,"wait_ms":100}),
    );
    let started = fixture.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}));
    let id = started["session_id"].as_str().unwrap();
    assert_eq!(
        fixture.call("terminal.take_stdout", json!({"session_id":id}))["status"],
        "pending"
    );
    fixture.call("terminal.stop", json!({"session_id":id}));
    let stopped = fixture.input(json!({"session_id":id,"wait_ms":750}));
    assert_eq!(stopped["state"], "cancelled", "{stopped}");
    assert_eq!(
        fixture.call("terminal.take_stdout", json!({"session_id":id})),
        json!({"session_id": id, "status":"unsuccessful"})
    );
}

#[test]
fn incomplete_utf8_is_preserved_without_advertising_an_empty_page() {
    let mut client = Fixture::new(true);
    let first = client.exec(json!({
        "command": r"printf 'ready\342'; read -r line; printf '\202\254'",
        "wait_ms": 500,
    }));
    assert_eq!(first["state"], "running", "{first}");
    assert_eq!(first["output"], "ready");
    assert_eq!(first["more_output"], false);
    let rest =
        client.input(json!({"session_id":first["session_id"],"chars":"ok\n","wait_ms": 1000}));
    assert_eq!(rest["state"], "exited", "{rest}");
    assert_eq!(rest["output"], "€");
    assert_eq!(rest["more_output"], false);
}

#[test]
fn system_toolchain_is_opt_in_and_never_uses_the_trusted_profile() {
    for (mode, toolchain) in [(None, "system"), (Some(("isolated", "[]")), "unknown")] {
        let mut fixture = Fixture::with_toolchain(true, None, mode, Some(toolchain));
        let result = fixture.call("terminal.prepare", json!({"command":"printf fixture"}));
        assert_eq!(result["error"]["code"], "terminal_disabled", "{result}");
    }
}

#[test]
fn system_toolchain_reviews_access_to_distribution_tools_and_private_scratch() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file()
        || !std::path::Path::new("/usr/bin/git").is_file()
    {
        return;
    }
    let mut fixture = Fixture::with_toolchain(
        true,
        None,
        Some(("isolated", r#"["note.txt"]"#)),
        Some("system"),
    );
    fs::write(fixture.root.join("note.txt"), "fixture note\n").unwrap();
    let caps = fixture.call("capabilities", Value::Null);
    assert_eq!(caps["terminal_toolchain"], "system-v1", "{caps}");
    assert_eq!(caps["terminal_saved_review"], "fresh-review-v1", "{caps}");
    let review = fixture.call(
        "terminal.prepare",
        json!({
            "command":"test \"$CARGO_TARGET_DIR\" = /tmp/harmony/target && test \"$CARGO_NET_OFFLINE\" = true && git --version && cat note.txt && printf scratch > /tmp/harmony/artifact && cat /tmp/harmony/artifact",
            "wait_ms": 750
        }),
    );
    assert_eq!(review["isolation"]["toolchain"], "system", "{review}");
    assert_eq!(review["isolation"]["files"], json!(["note.txt"]));
    let request = json!({"ticket":review["ticket"], "require_no_fresh_review": true});
    assert_eq!(
        fixture.call("terminal.check_prepared", request.clone()),
        json!({"checked":true})
    );
    let result = fixture.call("terminal.exec_prepared", request);
    assert_eq!(result["exit_code"], 0, "{result}");
    let output = result["output"].as_str().unwrap();
    assert!(output.starts_with("git version "));
    assert!(output.ends_with("fixture note\nscratch"));
    assert!(!fixture.root.join("artifact").exists());
}

#[test]
fn saved_review_check_and_launch_require_ordinary_isolated_scope() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    for policy in [
        r#"{"force_ask":[{"action":"terminal.exec","resource":"printf managed","effect":"ask"}]}"#,
        r#"{"no_save":[{"action":"terminal.exec","resource":"printf managed","effect":"deny"}]}"#,
    ] {
        let mut fixture = Fixture::with_profile(true, Some(policy), Some(("isolated", "[]")));
        let review = fixture.call(
            "terminal.prepare",
            json!({"command":"printf managed","wait_ms":750}),
        );
        assert_eq!(review["isolation"]["mode"], "bubblewrap-v1", "{review}");
        assert!(review["isolation"].get("toolchain").is_none());
        assert_eq!(review["review_required"], true, "{review}");
        let saved = json!({"ticket":review["ticket"],"require_no_fresh_review":true});
        for op in ["terminal.check_prepared", "terminal.exec_prepared"] {
            let rejected = fixture.call(op, saved.clone());
            assert_eq!(
                rejected["error"]["code"], "terminal_fresh_review_required",
                "{rejected}"
            );
        }
        let review = fixture.call(
            "terminal.prepare",
            json!({"command":"printf managed","wait_ms":750}),
        );
        let result = fixture.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}));
        assert_eq!(result["output"], "managed", "{result}");
    }
}

#[test]
fn network_registry_is_bound_to_one_prepared_command_and_has_no_direct_route() {
    if !std::path::Path::new("/usr/bin/bwrap").is_file() {
        return;
    }
    let mut fixture = Fixture::with_toolchain(true, None, Some(("isolated", "[]")), Some("system"));
    let scope = json!(["https://registry.npmjs.org"]);
    // The request is rejected by the local registry before any DNS or external connection.
    let args = json!({"command":"test -n \"$HARMONY_REGISTRY_URL\" && curl --silent --max-time 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:31872/unknown","wait_ms":1000,"network_origins":scope});
    assert_eq!(fixture.exec(args.clone())["status"], "error");
    let review = fixture.call("terminal.prepare", args.clone());
    assert_eq!(review["isolation"]["network_origins"], scope, "{review}");
    assert_eq!(review["review_required"], true);
    assert_eq!(
        fixture.call(
            "terminal.check_prepared",
            json!({"ticket":review["ticket"],"require_no_fresh_review":true})
        )["status"],
        "error"
    );
    assert_eq!(
        fixture.call("terminal.exec_prepared", json!({"ticket":review["ticket"]}))["status"],
        "error"
    );
    assert_eq!(
        fixture.call(
            "terminal.exec_prepared",
            json!({"ticket":review["ticket"],"allow_network_once":true})
        )["status"],
        "error"
    );
    let review = fixture.call("terminal.prepare", args);
    let mut result = fixture.call(
        "terminal.exec_prepared",
        json!({"ticket":review["ticket"],"allow_network_once":true}),
    );
    let mut output = result["output"].as_str().unwrap_or_default().to_string();
    while result["state"] == "running" {
        result = fixture.input(json!({"session_id":result["session_id"],"wait_ms":500}));
        output += result["output"].as_str().unwrap_or_default();
    }
    assert_eq!(result["exit_code"], 0, "{result} output={output:?}");
    assert_eq!(output, "403");
    let offline=fixture.exec(json!({"command":"test -z \"$HARMONY_REGISTRY_URL\" && test ! -e /run/harmony-registry/socket","wait_ms":500}));
    assert_eq!(offline["exit_code"], 0, "{offline}");
}
