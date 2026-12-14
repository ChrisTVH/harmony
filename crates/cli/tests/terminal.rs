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
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "harmony-terminal-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_harmony"));
        command.env_remove("HARMONY_PERMISSION_RULES");
        if let Some(policy) = policy {
            command.env("HARMONY_PERMISSION_RULES", policy);
        }
        let mut child = command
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
    let stopped = fixture.input(json!({"session_id":id,"action":"cancel","wait_ms":500}));
    assert_eq!(stopped["state"], "cancelled");
    assert_eq!(stopped["output_redacted"], true);
    assert!(stopped.get("output").is_none());
}
