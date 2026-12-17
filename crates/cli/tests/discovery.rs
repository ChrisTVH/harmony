#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

struct Workspace(PathBuf);
impl Workspace {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-discover-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn run(root: &Path, op: &str, params: Value) -> Value {
    run_with_env(root, op, params, &[])
}

fn run_with_env(root: &Path, op: &str, params: Value, vars: &[(&str, &Path)]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(root)
        .env_clear()
        .envs(vars.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        json!({"id":"test","version":1,"operation":op,"params":params})
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stdout.len() <= 64 * 1024 + 1);
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn lists_one_level_and_continues_after_the_previous_page() {
    let root = Workspace::new();
    fs::create_dir(root.0.join("src")).unwrap();
    fs::create_dir(root.0.join(".git")).unwrap();
    fs::write(root.0.join(".gitignore"), "note\n").unwrap();
    fs::write(root.0.join("note"), "hello").unwrap();
    fs::write(root.0.join("src/main"), "hello").unwrap();
    symlink("src", root.0.join("link")).unwrap();
    let first = run(&root.0, "fs.list", json!({"limit": 2}));
    assert_eq!(
        first["result"]["entries"],
        json!([
            {"name":".gitignore","kind":"file"}, {"name":"link","kind":"symlink"}
        ])
    );
    let rest = run(
        &root.0,
        "fs.list",
        json!({"limit": 2, "after": first["result"]["next_after"]}),
    );
    assert_eq!(
        rest["result"]["entries"],
        json!([
            {"name":"note","kind":"file"}, {"name":"src","kind":"directory"}
        ])
    );
    assert!(rest["result"]["next_after"].is_null());
    for path in ["link", ".git", "../", "/"] {
        assert_eq!(
            run(&root.0, "fs.list", json!({"path":path}))["status"],
            "error"
        );
    }
}

#[test]
fn finds_sorted_files_without_following_links_and_respects_ignores() {
    let root = Workspace::new();
    fs::create_dir(root.0.join("src")).unwrap();
    fs::write(root.0.join(".gitignore"), "*.tmp\nblocked/\n").unwrap();
    fs::write(root.0.join("src/.gitignore"), "!allow.tmp\n").unwrap();
    for name in [
        "src/allow.tmp",
        "src/skip.tmp",
        "src/main.rs",
        "src/.hidden.rs",
        "lib.rs",
    ] {
        fs::write(root.0.join(name), "one").unwrap();
    }
    symlink("src", root.0.join("alias")).unwrap();
    let found = run(&root.0, "fs.find", json!({"pattern":"*"}));
    assert_eq!(
        found["result"]["paths"],
        json!(["lib.rs", "src/allow.tmp", "src/main.rs"]),
        "{found}"
    );
    assert_eq!(found["result"]["truncated"], false);
    let hidden = run(
        &root.0,
        "fs.find",
        json!({"pattern":"*.rs","hidden":true,"path":"src","limit":1}),
    );
    assert_eq!(
        hidden["result"]["paths"],
        json!(["src/.hidden.rs"]),
        "{hidden}"
    );
    assert_eq!(hidden["result"]["truncated"], true);
    assert_eq!(hidden["result"]["truncation_reason"], "result_limit");
    let anchored = run(&root.0, "fs.find", json!({"pattern":"src/*.rs"}));
    assert_eq!(anchored["result"]["paths"], json!(["src/main.rs"]));
}

#[test]
fn grep_matches_text_with_context_and_reports_limits() {
    let root = Workspace::new();
    fs::write(root.0.join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(
        root.0.join("notes.txt"),
        "above\r\nKey[1]\r\nunder\nKey[2]\n",
    )
    .unwrap();
    fs::write(root.0.join("ignored.txt"), "Key[1]\n").unwrap();
    fs::write(root.0.join("binary.txt"), b"Key[1]\0").unwrap();
    let result = run(
        &root.0,
        "fs.grep",
        json!({"pattern":"key[1]","literal":true,"ignore_case":true,"include":"*.txt","context":1}),
    );
    assert_eq!(
        result["result"]["matches"],
        json!([{
            "path":"notes.txt","line":2,"match":{"text":"Key[1]","line_truncated":false},
            "before":[{"text":"above","line_truncated":false}],
            "after":[{"text":"under","line_truncated":false}]
        }]),
        "{result}"
    );
    assert_eq!(result["result"]["skipped_files"], 1);
    let one = run(
        &root.0,
        "fs.grep",
        json!({"pattern":"Key","path":"notes.txt","limit":1}),
    );
    assert_eq!(one["result"]["matches"].as_array().unwrap().len(), 1);
    assert_eq!(one["result"]["truncated"], true);
    assert_eq!(one["result"]["truncation_reason"], "result_limit");
    assert_eq!(
        run(&root.0, "fs.grep", json!({"pattern":"["}))["error"]["code"],
        "invalid_pattern"
    );
}

#[test]
fn grep_preserves_a_late_utf8_match_with_its_byte_span() {
    let root = Workspace::new();
    let prefix = "🦀".repeat(400);
    let line = format!("{prefix}MATCHé{}", "終".repeat(400));
    fs::write(root.0.join("long.txt"), &line).unwrap();
    let result = run(
        &root.0,
        "fs.grep",
        json!({"path":"long.txt","pattern":"MATCHé","literal":true}),
    );
    let hit = &result["result"]["matches"][0]["match"];
    let excerpt = hit["text"].as_str().unwrap();
    let start = hit["excerpt_byte_offset"].as_u64().unwrap() as usize;
    assert!(excerpt.len() <= 1024 && excerpt.contains("MATCHé"));
    assert_eq!(&line[start..start + excerpt.len()], excerpt);
    assert_eq!(hit["match_start_byte"], prefix.len());
    assert_eq!(hit["match_end_byte"], prefix.len() + "MATCHé".len());
}

#[test]
fn scoped_tools_require_a_project_and_share_credential_path_rules() {
    let root = Workspace::new();
    let home = root.0.join("home");
    let project = home.join("project");
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("public.txt"), "example").unwrap();
    let credentials = [".env.production", "sftp-config.json", "SFTP-Config.JSON"];
    for name in credentials {
        fs::write(project.join(name), "synthetic placeholder").unwrap();
    }
    let req = Path::new("1");
    let missing = [("HOME", home.as_path()), ("HARMONY_REQUIRE_READ_ROOT", req)];
    for (op, params) in [
        ("fs.list", json!({})),
        ("fs.list_prepare", json!({})),
        ("fs.list_approve", json!({"review_id":"fixture"})),
        ("fs.find", json!({"pattern":"*"})),
        ("fs.grep", json!({"pattern":"example"})),
        ("read.file", json!({"path":"public.txt"})),
    ] {
        assert_eq!(
            run_with_env(&project, op, params, &missing)["error"]["code"],
            "workspace_required"
        );
    }
    let broad = [
        missing[0],
        missing[1],
        ("HARMONY_READ_ROOT", home.as_path()),
    ];
    assert_eq!(
        run_with_env(&project, "fs.list", json!({}), &broad)["error"]["code"],
        "workspace_required"
    );
    let scoped = [
        missing[0],
        missing[1],
        ("HARMONY_READ_ROOT", project.as_path()),
    ];
    assert_eq!(
        run_with_env(&home, "fs.list", json!({}), &scoped)["error"]["code"],
        "workspace_required"
    );
    assert_eq!(
        run_with_env(
            &project,
            "fs.find",
            json!({"pattern":"*","hidden":true}),
            &scoped
        )["result"]["paths"],
        json!(["public.txt"])
    );
    assert_eq!(
        run_with_env(&project, "fs.list", json!({}), &scoped)["result"]["entries"],
        json!([{"name":"public.txt","kind":"file"}])
    );
    assert_eq!(
        run_with_env(&project, "read.file", json!({"path":"public.txt"}), &scoped)["status"],
        "ok"
    );
    assert_eq!(
        run_with_env(
            &project,
            "fs.grep",
            json!({"pattern":"placeholder","hidden":true}),
            &scoped
        )["result"]["matches"],
        json!([])
    );
    for name in credentials {
        for params in [json!({"path":name}), json!({"path":name,"view":"image"})] {
            assert_eq!(
                run_with_env(&project, "read.file", params, &scoped)["error"]["code"],
                "sensitive_path"
            );
        }
        assert_eq!(
            run_with_env(
                &project,
                "fs.grep",
                json!({"path":name,"pattern":"placeholder"}),
                &scoped
            )["error"]["code"],
            "sensitive_path"
        );
    }
}

#[test]
fn denied_ignore_rules_close_recursive_discovery() {
    let root = Workspace::new();
    fs::write(root.0.join(".gitignore"), "draft.txt\n").unwrap();
    fs::write(root.0.join("draft.txt"), "fixture text\n").unwrap();
    let policy = std::path::Path::new(
        r#"{"rules":[{"action":"read","resource":".gitignore","effect":"deny"}]}"#,
    );
    for op in ["fs.find", "fs.grep"] {
        let result = run_with_env(
            &root.0,
            op,
            json!({"pattern":"draft"}),
            &[("HARMONY_PERMISSION_RULES", policy)],
        );
        assert_eq!(result["error"]["code"], "ignore_policy_unavailable");
        assert!(result.get("result").is_none());
    }
}

struct ReviewStream {
    child: std::process::Child,
    output: std::io::BufReader<std::process::ChildStdout>,
}

impl ReviewStream {
    fn new(root: &Path, policy: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(root)
            .env_clear()
            .env("HARMONY_PERMISSION_RULES", policy)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = std::io::BufReader::new(child.stdout.take().unwrap());
        Self { child, output }
    }

    fn call(&mut self, op: &str, params: Value) -> Value {
        self.raw(&json!({"id":"fixture","version":1,"operation":op,"params":params}).to_string())
    }

    fn raw(&mut self, frame: &str) -> Value {
        use std::io::BufRead;
        writeln!(self.child.stdin.as_mut().unwrap(), "{frame}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }
}

impl Drop for ReviewStream {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

#[test]
fn an_exact_listing_approval_does_not_grant_recursive_or_child_access() {
    let root = Workspace::new();
    fs::create_dir_all(root.0.join("library/sub")).unwrap();
    for path in [
        "library/a",
        "library/b",
        "library/private",
        "library/wait",
        "library/.env",
        "library/sub/inner",
    ] {
        fs::write(root.0.join(path), "fixture").unwrap();
    }
    let policy = r#"{"rules":[
        {"action":"discover","resource":"library","effect":"ask"},
        {"action":"read","resource":"library/private","effect":"deny"},
        {"action":"discover","resource":"library/wait","effect":"ask"}
    ]}"#;
    let mut pipe = ReviewStream::new(&root.0, policy);
    let request = json!({"path":"./library","after":"a","limit":1});
    assert_eq!(
        pipe.call("fs.list", request.clone())["error"]["code"],
        "permission_required"
    );
    let preview = pipe.call("fs.list_prepare", request);
    assert_eq!(preview["result"]["path"], "library");
    assert_eq!(preview["result"]["limit"], 1);
    assert_eq!(preview["result"]["after"], "a");
    assert!(preview["result"].get("entries").is_none());
    let approval = json!({"review_id":preview["result"]["review_id"]});
    let mut independent = ReviewStream::new(&root.0, policy);
    assert_eq!(
        independent.call("fs.list_approve", approval.clone())["error"]["code"],
        "stale_list_review"
    );
    let page = pipe.call("fs.list_approve", approval.clone());
    assert_eq!(
        page["result"]["entries"],
        json!([{"name":"b","kind":"file"}])
    );
    assert_eq!(page["result"]["next_after"], "b");
    assert_eq!(
        pipe.call("fs.list_approve", approval)["error"]["code"],
        "stale_list_review"
    );
    assert_eq!(
        pipe.call("fs.list", json!({"path":"library","after":"b","limit":1}))["error"]["code"],
        "permission_required"
    );
    let next = pipe.call(
        "fs.list_prepare",
        json!({"path":"library","after":"b","limit":1}),
    );
    let result = pipe.call(
        "fs.list_approve",
        json!({"review_id":next["result"]["review_id"]}),
    );
    assert_eq!(
        result["result"]["entries"],
        json!([{"name":"sub","kind":"directory"}])
    );
    assert!(result["result"]["next_after"].is_null());
    for (op, params) in [
        ("fs.find", json!({"path":"library","pattern":"*"})),
        ("fs.grep", json!({"path":"library","pattern":"fixture"})),
        ("fs.list", json!({"path":"library/sub"})),
        ("fs.list_prepare", json!({"path":"library/sub"})),
    ] {
        let response = pipe.call(op, params);
        assert!(response.get("result").is_none(), "{response}");
        let code = response["error"]["code"].as_str().unwrap();
        if matches!(op, "fs.find" | "fs.grep") {
            assert!(
                matches!(code, "ignore_policy_unavailable" | "permission_required"),
                "{response}"
            );
        } else {
            assert_eq!(code, "permission_required");
        }
    }
}

#[test]
fn listing_review_rechecks_identity_and_never_overrides_read_policy() {
    let root = Workspace::new();
    fs::create_dir(root.0.join("manual")).unwrap();
    let policy = r#"{"rules":[{"action":"discover","resource":"manual","effect":"ask"}]}"#;
    let mut pipe = ReviewStream::new(&root.0, policy);
    let req = json!({"path":"manual"});
    let preview = pipe.call("fs.list_prepare", req.clone());
    fs::write(root.0.join("manual/late"), "").unwrap();
    assert_eq!(
        pipe.call(
            "fs.list_approve",
            json!({"review_id":preview["result"]["review_id"]})
        )["error"]["code"],
        "stale_list_review"
    );
    let preview = pipe.call("fs.list_prepare", req.clone());
    fs::rename(root.0.join("manual"), root.0.join("saved")).unwrap();
    fs::create_dir(root.0.join("manual")).unwrap();
    assert_eq!(
        pipe.call(
            "fs.list_approve",
            json!({"review_id":preview["result"]["review_id"]})
        )["error"]["code"],
        "stale_list_review"
    );
    let preview = pipe.call("fs.list_prepare", req.clone());
    assert_eq!(
        pipe.call(
            "fs.list_approve",
            json!({"review_id":preview["result"]["review_id"],"after":"other"})
        )["error"]["code"],
        "invalid_request"
    );
    assert_eq!(
        pipe.call(
            "fs.list_approve",
            json!({"review_id":preview["result"]["review_id"]})
        )["error"]["code"],
        "stale_list_review"
    );
    for (effect, code) in [
        ("deny", "permission_denied"),
        ("ask", "permission_required"),
    ] {
        let policy = json!({"rules":[
            {"action":"discover","resource":"manual","effect":"ask"},
            {"action":"read","resource":"manual","effect":effect}
        ]});
        let mut denied = ReviewStream::new(&root.0, &policy.to_string());
        assert_eq!(
            denied.call("fs.list_prepare", req.clone())["error"]["code"],
            code
        );
    }
}

#[test]
fn an_intervening_invalid_frame_retires_the_listing_review() {
    let root = Workspace::new();
    let policy = r#"{"rules":[{"action":"discover","resource":".","effect":"ask"}]}"#;
    let mut pipe = ReviewStream::new(&root.0, policy);
    for (frame, error) in [
        ("{".into(), "invalid_request"),
        (" ".repeat(65_537), "invalid_request"),
        (
            json!({"id":"old","version":99,"operation":"fs.list_approve"}).to_string(),
            "unsupported_version",
        ),
    ] {
        let preview = pipe.call("fs.list_prepare", json!({}));
        assert_eq!(preview["status"], "ok");
        assert_eq!(pipe.raw(&frame)["error"]["code"], error);
        assert_eq!(
            pipe.call(
                "fs.list_approve",
                json!({"review_id":preview["result"]["review_id"]})
            )["error"]["code"],
            "stale_list_review"
        );
    }
}

#[test]
fn an_unverifiable_ignore_file_is_not_optional_even_below_the_search_root() {
    let root = Workspace::new();
    fs::create_dir_all(root.0.join("docs/.gitignore")).unwrap();
    for operation in ["fs.find", "fs.grep"] {
        let response = run(&root.0, operation, json!({"pattern":"example"}));
        assert_eq!(response["error"]["code"], "ignore_policy_unavailable");
    }
}

#[test]
fn recursive_depth_limit_reports_a_reason_separate_from_result_limits() {
    let root = Workspace::new();
    fs::create_dir_all(root.0.join("d/".repeat(64))).unwrap();
    let reply = run(&root.0, "fs.find", json!({"pattern":"*.md"}));
    assert_eq!(
        reply["result"],
        json!({"paths":[],"truncated":true,"truncation_reason":"depth_limit"})
    );
}
