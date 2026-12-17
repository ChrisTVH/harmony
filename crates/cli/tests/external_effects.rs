#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

struct Fixture {
    path: PathBuf,
    home: PathBuf,
    project: PathBuf,
    external: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-external-effects-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        let path = path.canonicalize().unwrap();
        let fixture = Self {
            home: path.join("home"),
            project: path.join("project"),
            external: path.join("external"),
            path,
        };
        for directory in [&fixture.home, &fixture.project, &fixture.external] {
            fs::create_dir(directory).unwrap();
        }
        fs::write(fixture.project.join("project-only.txt"), "not mounted\n").unwrap();
        fs::write(fixture.external.join("note.txt"), "before\n").unwrap();
        fs::write(fixture.external.join("unselected.txt"), "not selected\n").unwrap();
        fixture
    }

    fn connect(&self, patch: bool, terminal: bool, read: &str, exec: &str) -> Connection {
        self.connect_observation(patch, terminal, read, exec, "allow")
    }

    fn connect_observation(
        &self,
        patch: bool,
        terminal: bool,
        read: &str,
        exec: &str,
        observe: &str,
    ) -> Connection {
        let root = &self.external;
        let files = format!("{}/*", root.display());
        let policy = json!({"profile":"fixture","profiles":{"fixture":[
            {"action":"external_directory","resource":root,"effect":"ask"},
            {"action":"read","resource":root,"effect":read},
            {"action":"read","resource":files,"effect":read},
            {"action":"patch.apply","resource":root,"effect":"ask"},
            {"action":"patch.apply","resource":files,"effect":"ask"},
            {"action":"terminal.exec","resource":"*","effect":exec},
            {"action":"terminal.observe","resource":"*","effect":observe}
        ]}});
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .env_clear()
            .env("HOME", &self.home)
            .env("HARMONY_READ_ROOT", &self.project)
            .env("HARMONY_EXTERNAL_READ_ROOT", root)
            .env("HARMONY_EXTERNAL_DIRECTORY_PILOT", "1")
            .env(
                "HARMONY_EXTERNAL_PATCH_TRUSTED",
                if patch { "1" } else { "0" },
            )
            .env(
                "HARMONY_EXTERNAL_TERMINAL",
                if terminal { "1" } else { "0" },
            )
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .current_dir(&self.project)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().unwrap());
        Connection {
            child,
            input,
            output,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct Connection {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Connection {
    fn call(&mut self, operation: &str, params: Value) -> Value {
        let request =
            json!({"id":"external-effects","version":1,"operation":operation,"params":params});
        writeln!(self.input.as_mut().unwrap(), "{request}").unwrap();
        let mut line = String::new();
        assert!(self.output.read_line(&mut line).unwrap() > 0);
        assert!(line.len() <= 65537);
        serde_json::from_str(&line).unwrap()
    }

    fn prepare(&mut self, operation: &str, params: Value) -> Value {
        let result = self.call(operation, params);
        assert_eq!(result["status"], "ok", "{result}");
        result["result"].clone()
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        drop(self.input.take());
        let _ = self.child.wait();
    }
}

const PATCH: &str =
    "*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+after\n*** End Patch\n";

#[test]
fn external_patch_changes_only_the_reviewed_original_once() {
    let fixture = Fixture::new();
    let params = json!({"patchText":PATCH});
    let file = fixture.external.join("note.txt");
    let mut disabled = fixture.connect(false, false, "allow", "deny");
    assert_eq!(
        disabled.call("external.patch_prepare", params.clone())["error"]["code"],
        "external_disabled"
    );
    let mut read_requires_review = fixture.connect(true, false, "ask", "deny");
    assert_eq!(
        read_requires_review.call("external.patch_prepare", params.clone())["status"],
        "error"
    );
    let mut host = fixture.connect(true, false, "allow", "deny");
    let review = host.prepare("external.patch_prepare", params.clone());
    assert_eq!(review["diffs"][0]["change"]["path"], "note.txt");
    assert!(
        review["diffs"][0]["diff"]
            .as_str()
            .unwrap()
            .contains("+after")
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), "before\n");
    let ticket = json!({"ticket": review["ticket"]});
    let mut other = fixture.connect(true, false, "allow", "deny");
    assert_eq!(
        other.call("external.patch_apply", ticket.clone())["error"]["code"],
        "external_changed"
    );
    fs::write(&file, "changed by fixture\n").unwrap();
    assert_eq!(host.call("external.patch_apply", ticket)["status"], "error");
    assert_eq!(fs::read_to_string(&file).unwrap(), "changed by fixture\n");
    fs::write(&file, "before\n").unwrap();

    let review = host.prepare("external.patch_prepare", params);
    let ticket = json!({"ticket":review["ticket"]});
    assert_eq!(
        host.call("external.patch_apply", ticket.clone())["status"],
        "ok"
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), "after\n");
    assert_eq!(
        host.call("external.patch_apply", ticket)["error"]["code"],
        "external_changed"
    );
    assert!(!fixture.project.join("note.txt").exists());
    assert_eq!(
        fs::read_to_string(fixture.external.join("unselected.txt")).unwrap(),
        "not selected\n"
    );
}

#[test]
fn external_terminal_checks_manifest_policy_and_revocation_before_any_command() {
    let fixture = Fixture::new();
    let params = json!({"command":"cat /tmp/harmony/inputs/input-1.txt","files":["note.txt"]});
    let mut denied = fixture.connect(false, true, "allow", "deny");
    assert_eq!(
        denied.call("external.terminal_prepare", params.clone())["error"]["code"],
        "permission_denied"
    );
    let mut host = fixture.connect(false, true, "allow", "ask");
    let preview = host.prepare("external.terminal_prepare", params.clone());
    assert_eq!(
        preview["files"][0]["input"],
        "/tmp/harmony/inputs/input-1.txt"
    );
    assert_eq!(preview["files"][0]["bytes"], 7);
    assert!(preview.get("output").is_none());
    let ticket = json!({"ticket":preview["ticket"]});
    let mut other = fixture.connect(false, true, "allow", "ask");
    assert_eq!(
        other.call("external.terminal_run", ticket.clone())["error"]["code"],
        "external_changed"
    );
    fs::write(fixture.external.join("note.txt"), "changed by fixture\n").unwrap();
    assert_eq!(
        host.call("external.terminal_run", ticket)["error"]["code"],
        "external_changed"
    );
    let preview = host.prepare("external.terminal_prepare", params);
    host.call("capabilities", Value::Null);
    assert_eq!(
        host.call("external.terminal_run", json!({"ticket":preview["ticket"]}))["error"]["code"],
        "external_changed"
    );
    fs::write(fixture.external.join("note.txt"), "a".repeat(4097)).unwrap();
    fs::write(fixture.external.join("unselected.txt"), "b".repeat(4096)).unwrap();
    let oversized = host.call(
        "external.terminal_prepare",
        json!({
            "command": "cat /tmp/harmony/inputs/input-1.txt",
            "files": ["note.txt", "unselected.txt"],
        }),
    );
    assert_eq!(oversized["error"]["code"], "external_input_limit");
    assert!(oversized["result"].get("ticket").is_none());
}

#[test]
#[ignore = "requires Bubblewrap and working unprivileged user namespaces"]
fn external_terminal_uses_only_sealed_copies_and_never_writes_back() {
    let fixture = Fixture::new();
    let mut host = fixture.connect(false, true, "allow", "ask");
    let preview = host.prepare("external.terminal_prepare", json!({
        "command": "if (printf replacement > /tmp/harmony/inputs/input-1.txt) 2>/dev/null; then exit 42; fi; test ! -e /workspace/project-only.txt && test ! -e /workspace/unselected.txt && cat /tmp/harmony/inputs/input-1.txt",
        "files": ["note.txt"]
    }));
    let result = host.call("external.terminal_run", json!({"ticket":preview["ticket"]}));
    assert_eq!(result["status"], "ok", "{result}");
    let result = &result["result"];
    assert_eq!(result["exit_code"], 0, "{result}");
    assert_eq!(result["output"], "before\n");
    assert!(result.get("session_id").is_none());
    let mut cannot_observe = fixture.connect_observation(false, true, "allow", "ask", "deny");
    let review = cannot_observe.prepare(
        "external.terminal_prepare",
        json!({
            "command":"cat /tmp/harmony/inputs/input-1.txt",
            "files":["note.txt"],
        }),
    );
    let hidden = cannot_observe.call("external.terminal_run", json!({"ticket": review["ticket"]}));
    assert_eq!(
        hidden["result"],
        json!({"state":"exited", "output_redacted":true})
    );
    assert_eq!(
        fs::read_to_string(fixture.external.join("note.txt")).unwrap(),
        "before\n"
    );
}

#[test]
fn initial_external_review_requires_a_workspace_not_a_new_ticket() {
    let fixture = Fixture::new();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env_clear()
        .env("HOME", &fixture.home)
        .env("HARMONY_EXTERNAL_DIRECTORY_PILOT", "1")
        .env("HARMONY_EXTERNAL_TERMINAL", "1")
        .env("HARMONY_EXTERNAL_PATCH_TRUSTED", "1")
        .current_dir(&fixture.project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut host = Connection {
        input: child.stdin.take(),
        output: BufReader::new(child.stdout.take().unwrap()),
        child,
    };
    for op in ["external.terminal_prepare", "external.patch_prepare"] {
        assert_eq!(
            host.call(op, json!({}))["error"]["code"],
            "workspace_required"
        );
    }
}
