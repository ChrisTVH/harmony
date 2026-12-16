#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

struct Connection {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Connection {
    fn frame(&mut self, frame: &str) -> Value {
        writeln!(self.input.as_mut().unwrap(), "{frame}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn request(&mut self, operation: &str, params: Value) -> Value {
        let mut request = json!({"id":"fixture","version":1,"operation":operation});
        if !params.is_null() {
            request["params"] = params;
        }
        self.frame(&request.to_string())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        drop(self.input.take());
        let _ = self.child.wait();
    }
}

#[test]
fn external_review_is_one_use_and_local_to_one_stream() {
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let scratch =
        Scratch(std::env::temp_dir().join(format!("harmony-external-{}", std::process::id())));
    fs::create_dir(&scratch.0).unwrap();
    let home = scratch.0.join("home");
    let project = scratch.0.join("project");
    let references = scratch.0.join("references");
    for dir in [&home, &project, &references] {
        fs::create_dir(dir).unwrap();
    }
    fs::write(references.join("note.txt"), "reference fixture").unwrap();
    let references = references.canonicalize().unwrap();
    let policy = json!({
        "profile":"reader",
        "profiles":{"reader":[
            {"action":"external_directory","resource":references,"effect":"ask"},
            {"action":"read","resource":references,"effect":"allow"},
            {"action":"read","resource":references.join("note.txt"),"effect":"allow"}
        ]}
    });
    let connect = |policy: &Value, pilot: bool| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .env_clear()
            .env("HOME", &home)
            .env("HARMONY_READ_ROOT", &project)
            .env("HARMONY_EXTERNAL_READ_ROOT", &references)
            .env(
                "HARMONY_EXTERNAL_DIRECTORY_PILOT",
                if pilot { "1" } else { "0" },
            )
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .current_dir(&project)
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
    };
    let mut legacy = connect(&policy, false);
    let preview = legacy.request("external.prepare", json!({"path":"note.txt"}));
    assert_eq!(preview["status"], "ok", "{preview}");
    assert!(preview["result"].get("directory_scope").is_none());
    assert!(preview["result"].get("standing").is_some());
    let mut primary = connect(&policy, true);
    let prepare = |client: &mut Connection| {
        let preview = client.request("external.prepare", json!({"path":"note.txt"}));
        assert_eq!(preview["status"], "ok", "{preview}");
        assert!(preview["result"].get("text").is_none());
        let scope = &preview["result"]["directory_scope"];
        assert_eq!(scope["project"], json!(project));
        assert!(scope["project_identity"].as_str().unwrap().contains(':'));
        assert_eq!(scope["root_identity"], preview["result"]["root_identity"]);
        json!({"path":"note.txt","approval":preview["result"]["approval"]})
    };
    let params = prepare(&mut primary);
    let mut other = connect(&policy, true);
    assert_eq!(
        other.request("external.read", params.clone())["error"]["code"],
        "external_changed"
    );
    assert_eq!(
        primary.request("external.read", params.clone())["result"]["text"],
        "reference fixture"
    );
    assert_eq!(
        primary.request("external.read", params)["error"]["code"],
        "external_changed"
    );

    for intervening in ["invalid_frame", "capabilities"] {
        let params = prepare(&mut primary);
        if intervening == "invalid_frame" {
            assert_eq!(primary.frame("invalid")["error"]["code"], "invalid_request");
        } else {
            assert_eq!(primary.request(intervening, Value::Null)["status"], "ok");
        }
        assert_eq!(
            primary.request("external.read", params)["error"]["code"],
            "external_changed"
        );
    }

    let old = prepare(&mut primary);
    let current = prepare(&mut primary);
    assert_ne!(old["approval"], current["approval"]);
    assert_eq!(
        primary.request("external.read", old)["error"]["code"],
        "external_changed"
    );
    assert_eq!(
        primary.request("external.read", current)["error"]["code"],
        "external_changed"
    );
    for (field, effect) in [("force_ask", "ask"), ("no_save", "deny")] {
        let mut managed = policy.clone();
        managed[field] =
            json!([{"action":"external_directory","resource":references,"effect":effect}]);
        let mut channel = connect(&managed, true);
        let preview = channel.request("external.prepare", json!({"path":"note.txt"}));
        assert_eq!(preview["status"], "ok", "{preview}");
        assert!(preview["result"].get("directory_scope").is_none());
        assert!(preview["result"].get("standing").is_none());
        assert!(preview["result"].get("text").is_none());
    }
}
