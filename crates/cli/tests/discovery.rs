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
    fs::write(project.join(".env.production"), "synthetic placeholder").unwrap();
    let req = Path::new("1");
    let missing = [("HOME", home.as_path()), ("HARMONY_REQUIRE_READ_ROOT", req)];
    for (op, params) in [
        ("fs.list", json!({})),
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
    for params in [
        json!({"path":".env.production"}),
        json!({"path":".env.production","view":"image"}),
    ] {
        assert_eq!(
            run_with_env(&project, "read.file", params, &scoped)["error"]["code"],
            "sensitive_path"
        );
    }
    assert_eq!(
        run_with_env(
            &project,
            "fs.grep",
            json!({"path":".env.production","pattern":"placeholder"}),
            &scoped
        )["error"]["code"],
        "sensitive_path"
    );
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
