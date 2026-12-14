#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::symlink,
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-read-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn call(&self, params: Value) -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(&self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({"id":"read-test","version":1,"operation":"read.file","params":params})
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        assert!(output.stdout.len() <= 65_537);
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(response["id"], "read-test");
        response
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn reads_pages_without_leaking_other_files_or_opening_special_paths() {
    let work = Workspace::new();
    let outside = Workspace::new();
    fs::write(work.0.join("note"), "first\r\nsecond\nlast").unwrap();
    fs::write(work.0.join("binary"), b"bad\x00contents").unwrap();
    fs::write(work.0.join("broken-utf8"), b"bad\xffencoding").unwrap();
    fs::write(work.0.join("pdf"), b"%PDF-1.7\n").unwrap();
    fs::create_dir(work.0.join(".git")).unwrap();
    fs::write(work.0.join(".git/config"), "hidden").unwrap();
    fs::write(outside.0.join("secret"), "outside").unwrap();
    symlink(outside.0.join("secret"), work.0.join("shortcut")).unwrap();

    let page = work.call(json!({"path":"note","limit":2}));
    assert_eq!(page["result"]["content"], "first\r\nsecond\n");
    assert_eq!(page["result"]["next"], 3);
    assert_eq!(
        work.call(json!({"path":"note","offset":-1}))["result"]["content"],
        "last"
    );
    for (path, code) in [
        ("shortcut", "unsafe_path"),
        (".git/config", "invalid_request"),
        ("../secret", "invalid_request"),
        (".", "not_regular_file"),
        ("missing", "file_not_found"),
        ("binary", "unsupported_format"),
        ("broken-utf8", "unsupported_format"),
    ] {
        assert_eq!(work.call(json!({"path":path}))["error"]["code"], code);
    }
}

#[test]
fn enforces_frame_budget_and_rejects_an_image_changed_between_pages() {
    let work = Workspace::new();
    let path = work.0.join("screenshot.txt");
    // A PNG header is enough for MIME routing; real PNG decoding is tested through Pi.
    let mut image = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    image.resize(100_000, 0x19);
    fs::write(&path, &image).unwrap();
    let first = work.call(json!({"path":"screenshot.txt"}))["result"].clone();
    assert_eq!(first["kind"], "image");
    assert_eq!(first["mime"], "image/png");
    assert_eq!(first["data"].as_str().unwrap().len(), 61_440);
    let args = json!({
        "path":"screenshot.txt",
        "byte_offset": first["next_byte_offset"],
        "revision": first["revision"],
    });
    assert_eq!(work.call(args.clone())["result"]["byte_offset"], 46_080);
    fs::rename(&path, work.0.join("old")).unwrap();
    fs::write(&path, &image).unwrap();
    assert_eq!(work.call(args)["error"]["code"], "file_changed");

    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(2_097_153)
        .unwrap();
    assert_eq!(
        work.call(json!({"path":"screenshot.txt"}))["error"]["code"],
        "image_too_large"
    );
}

#[test]
fn reviewed_text_is_single_use_and_bound_to_the_file_snapshot() {
    use std::io::{BufRead, BufReader};
    let work = Workspace::new();
    let note = work.0.join("note.txt");
    fs::write(&note, "fixture original\n").unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&work.0)
        .env_clear()
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[{"action":"read","resource":"note.txt","effect":"ask"}]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut request = |operation: &str, params: Value| -> Value {
        writeln!(
            input,
            "{}",
            json!({ "id":"read-review","version":1,"operation":operation,"params":params })
        )
        .unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    let args = json!({"path":"note.txt","view":"text"});
    assert_eq!(
        request("read.file", args.clone())["error"]["code"],
        "permission_required"
    );
    let prepare = request("read.prepare", args.clone());
    assert_eq!(prepare["result"]["path"], "note.txt");
    assert!(!prepare.to_string().contains("fixture original"));
    let approval = json!({"review_id":prepare["result"]["review_id"]});
    assert_eq!(
        request("read.approve", approval.clone())["result"]["content"],
        "fixture original\n"
    );
    assert_eq!(
        request("read.approve", approval)["error"]["code"],
        "stale_read_review"
    );
    let second = request("read.prepare", args);
    fs::write(&note, "fixture changed after review\n").unwrap();
    let stale = request(
        "read.approve",
        json!({"review_id":second["result"]["review_id"]}),
    );
    assert_eq!(stale["error"]["code"], "stale_read_review");
    assert!(stale.get("result").is_none());
    drop(input);
    assert!(child.wait().unwrap().success());
}

#[test]
fn reviewed_visual_continuation_is_bounded_to_the_prepared_image_and_next_offset() {
    use std::io::{BufRead, BufReader};
    let work = Workspace::new();
    let path = work.0.join("visual.bin");
    let mut image = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    image.resize(100_000, 0x35);
    fs::write(&path, &image).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&work.0)
        .env_clear()
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[{"action":"read","resource":"visual.bin","effect":"ask"}]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut request = |operation: &str, params: Value| -> Value {
        writeln!(
            input,
            "{}",
            json!({"id":"visual-review","version":1,"operation":operation,"params":params})
        )
        .unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        assert!(line.len() <= 65_537);
        serde_json::from_str(&line).unwrap()
    };
    let args = json!({"path":"visual.bin","view":"image"});
    assert_eq!(
        request("read.file", args.clone())["error"]["code"],
        "permission_required"
    );
    let review = request("read.prepare", args.clone());
    assert_eq!(review["result"]["view"], "image");
    assert!(review["result"].get("data").is_none());
    let id = &review["result"]["review_id"];
    let first = request("read.approve", json!({"review_id": id}));
    assert_eq!(first["result"]["kind"], "image");
    let offset = first["result"]["next_byte_offset"].as_u64().unwrap();
    let next = request("read.continue", json!({"review_id":id,"offset":offset}));
    assert_eq!(next["result"]["byte_offset"], offset);
    assert_eq!(next["result"]["revision"], first["result"]["revision"]);
    let next_offset = next["result"]["next_byte_offset"].as_u64().unwrap();
    let last = request(
        "read.continue",
        json!({"review_id":id,"offset":next_offset}),
    );
    assert_eq!(last["result"]["byte_offset"], next_offset);
    assert_eq!(last["result"]["next_byte_offset"], Value::Null);
    assert_eq!(
        request(
            "read.continue",
            json!({"review_id":id,"offset":next_offset})
        )["error"]["code"],
        "stale_read_review"
    );

    let review = request("read.prepare", args.clone());
    let id = &review["result"]["review_id"];
    let first = request("read.approve", json!({"review_id":id}));
    let offset = &first["result"]["next_byte_offset"];
    assert_eq!(
        request(
            "read.continue",
            json!({"review_id":id,"offset":offset,"page":2})
        )["error"]["code"],
        "invalid_request"
    );
    assert_eq!(
        request("read.continue", json!({"review_id":id,"offset":offset}))["error"]["code"],
        "stale_read_review"
    );

    let review = request("read.prepare", args);
    let id = &review["result"]["review_id"];
    let first = request("read.approve", json!({"review_id":id}));
    image.push(7);
    fs::write(&path, &image).unwrap();
    let changed = request(
        "read.continue",
        json!({"review_id":id,"offset":first["result"]["next_byte_offset"]}),
    );
    assert_eq!(changed["error"]["code"], "stale_read_review");
    assert!(changed.get("result").is_none());
    drop(input);
    assert!(child.wait().unwrap().success());
}

#[test]
fn visual_permission_is_independent_and_blocks_implicit_attachments() {
    let work = Workspace::new();
    fs::write(work.0.join("note.txt"), "fixture text\n").unwrap();
    let mut image = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    image.resize(64, 0x35);
    fs::write(work.0.join("visual.png"), image).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&work.0).env_clear()
        .env("HARMONY_PERMISSION_RULES", r#"{"rules":[{"action":"read","resource":"*","effect":"allow"},{"action":"view","resource":"*","effect":"deny"}]}"#)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let requests = [
        ("read.file", json!({"path":"note.txt","view":"text"})),
        ("read.file", json!({"path":"visual.png","view":"image"})),
        ("read.file", json!({"path":"visual.png"})),
        (
            "read.prepare",
            json!({"path":"visual.png","view":"image","page":0}),
        ),
        ("read.prepare", json!({"path":"visual.png","view":"image"})),
    ];
    for (i, (operation, params)) in requests.into_iter().enumerate() {
        writeln!(
            input,
            "{}",
            json!({"id":i.to_string(),"version":1,"operation":operation,"params":params})
        )
        .unwrap();
    }
    drop(input);
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let answers: Vec<Value> = String::from_utf8(result.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(answers.len(), 5);
    assert_eq!(answers[0]["result"]["content"], "fixture text\n");
    for index in [1, 2, 4] {
        assert_eq!(answers[index]["error"]["code"], "permission_denied");
        assert!(answers[index].get("result").is_none());
    }
    assert_eq!(answers[3]["error"]["code"], "invalid_request");
}

#[test]
fn delegation_uses_only_plain_text_and_never_reuses_a_saved_read_grant() {
    let work = Workspace::new();
    let root = work.0.canonicalize().unwrap();
    fs::write(root.join("public.txt"), "allowed snapshot").unwrap();
    fs::write(root.join("review.txt"), "not delegated").unwrap();
    fs::write(root.join("oversize.txt"), "x".repeat(4097)).unwrap();
    fs::write(root.join("binary.txt"), b"bad\0bytes").unwrap();
    symlink(root.join("public.txt"), root.join("alias.txt")).unwrap();
    let policy = json!({
        "profile":"primary",
        "profiles":{"primary":[
            {"action":"delegate","resource":"reader","effect":"ask"},
            {"action":"read","resource":"*","effect":"allow"},
            {"action":"read","resource":"review.txt","effect":"ask"}
        ]},
        "saved":[{"project":root,"profile":"primary","action":"read","resource":"review.txt"}]
    });
    let call = |operation: &str, path: &str, agent: Option<&str>| {
        let mut params = json!({"path":path});
        if let Some(agent) = agent {
            params["agent"] = json!(agent);
        }
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(&root)
            .env("HARMONY_READ_ROOT", &root)
            .env("HARMONY_PERMISSION_RULES", policy.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({
                "id":"test","version":1,"operation":operation,"params":params
            })
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    assert_eq!(
        call("read.file", "review.txt", None)["result"]["content"],
        "not delegated"
    );
    assert_eq!(
        call("read.delegated", "public.txt", Some("reader"))["result"]["text"],
        "allowed snapshot"
    );
    for (path, agent, code) in [
        ("review.txt", "reader", "permission_required"),
        ("public.txt", "different", "permission_denied"),
        ("oversize.txt", "reader", "limit_exceeded"),
        ("binary.txt", "reader", "unsupported_type"),
        ("alias.txt", "reader", "unsafe_path"),
        ("../public.txt", "reader", "invalid_request"),
    ] {
        assert_eq!(
            call("read.delegated", path, Some(agent))["error"]["code"],
            code,
            "{path}"
        );
    }
}
