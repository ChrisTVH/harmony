#![cfg(target_os = "linux")]

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};

struct Workspace(PathBuf);
impl Workspace {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-patch-{}-{}",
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

fn patch(id: &str, patch_text: &str) -> Value {
    json!({"id":id,"version":1,"operation":"apply_patch","params":{"patchText":patch_text}})
}

fn review(id: &str, text: &str) -> Value {
    json!({"id":id,"version":1,"operation":"patch.preview","params":{"patchText":text}})
}

fn approved(id: &str, text: &str, review: &Value) -> Value {
    let mut request = patch(id, text);
    request["params"]["approval"] = review["result"]["approval"].clone();
    assert!(request["params"]["approval"].is_string(), "{review}");
    request
}

fn run(root: Option<&Path>, requests: Vec<Value>) -> Vec<Value> {
    run_with_opt_in(root, true, requests)
}

fn run_with_opt_in(root: Option<&Path>, trusted: bool, requests: Vec<Value>) -> Vec<Value> {
    run_with_formatter(root, trusted, None, requests)
}

fn run_with_formatter(
    root: Option<&Path>,
    trusted: bool,
    formatter: Option<&Path>,
    requests: Vec<Value>,
) -> Vec<Value> {
    run_in_backend(
        Path::new(env!("CARGO_BIN_EXE_harmony")),
        root,
        trusted.then_some("1"),
        formatter,
        requests,
    )
}

fn run_in_backend(
    binary: &Path,
    root: Option<&Path>,
    mode: Option<&str>,
    formatter: Option<&Path>,
    requests: Vec<Value>,
) -> Vec<Value> {
    let mut child = Command::new(binary)
        .env_clear()
        .envs(root.map(|root| ("HARMONY_APPLY_PATCH_ROOT", root)))
        .envs(mode.map(|mode| ("HARMONY_APPLY_PATCH_TRUSTED", mode)))
        .envs(formatter.map(|formatter| ("HARMONY_PATCH_RUSTFMT", formatter)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for value in requests {
        writeln!(input, "{value}").unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty(), "{:?}", output.stderr);
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn announces_write_but_requires_operator_root_and_keeps_existing_operations() {
    let result = run(
        None,
        vec![
            json!({"id":"catalog","version":1,"operation":"capabilities"}),
            patch(
                "denied",
                "*** Begin Patch\n*** Add File: a\n+x\n*** End Patch",
            ),
            json!({"id":"status","version":1,"operation":"status"}),
            json!({"id":"providers","version":1,"operation":"websearch.providers"}),
            json!({"id":"query","version":1,"operation":"websearch.query","params":{"query":"rust"}}),
        ],
    );
    assert_eq!(result.len(), 5);
    assert_eq!(result[0]["id"], "catalog");
    assert_eq!(
        result[0]["result"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["operation"] == "apply_patch")
            .unwrap()["permissions"],
        json!(["write"])
    );
    assert_eq!(result[1]["id"], "denied");
    assert_eq!(result[1]["error"]["code"], "permission_denied");
    assert_eq!(result[2]["result"]["ready"], true);
    assert_eq!(
        result[3]["result"]["providers"].as_array().unwrap().len(),
        6
    );
    assert_eq!(result[4]["error"]["code"], "search_disabled");
}

#[test]
fn late_mismatch_leaves_the_complete_tree_unchanged() {
    let root = Workspace::new();
    fs::create_dir(root.0.join("sub")).unwrap();
    fs::write(root.0.join("a"), "old\n").unwrap();
    fs::write(root.0.join("sub/b"), "original\n").unwrap();
    let before = inventory(&root.0);
    let result = run(
        Some(&root.0),
        vec![review(
            "late",
            "*** Begin Patch\n*** Add File: new\n+new\n*** Update File: a\n@@\n-old\n+changed\n*** Update File: sub/b\n@@\n-missing\n+wrong\n*** End Patch",
        )],
    );
    assert_eq!(result.len(), 1);
    assert_eq!(result[0]["id"], "late");
    assert_eq!(result[0]["error"]["code"], "context_mismatch");
    assert_eq!(inventory(&root.0), before);
}

#[test]
fn applies_chained_actions_to_virtual_state_and_reports_in_order() {
    let root = Workspace::new();
    fs::write(root.0.join("old"), b"original\n").unwrap();
    let text = "*** Begin Patch\n*** Add File: input\n+old\n*** Update File: input\n@@\n-old\n+new\n*** Update File: input\n*** Move to: output\n*** Delete File: old\n*** End Patch";
    let prepared = run(Some(&root.0), vec![review("preview", text)]);
    assert_eq!(
        inventory(&root.0),
        vec![("old".into(), Some(b"original\n".to_vec()))]
    );
    let result = run(Some(&root.0), vec![approved("ok", text, &prepared[0])]);
    assert_eq!(
        result[0]["result"]["changes"],
        json!([
                {"kind":"added","path":"input"},{"kind":"updated","path":"input"},
                {"kind":"moved","from":"input","path":"output"},{"kind":"deleted","path":"old"}
        ])
    );
    assert_eq!(result[0]["result"]["diffs"], prepared[0]["result"]["diffs"]);
    assert_eq!(result[0]["result"]["diffs"].as_array().unwrap().len(), 4);
    assert!(
        result[0]["result"]["diffs"][1]["diff"]
            .as_str()
            .unwrap()
            .contains("-old\n+new")
    );
    assert_eq!(
        inventory(&root.0),
        vec![("output".into(), Some(b"new\n".to_vec()))]
    );
}

#[test]
fn refuses_paths_collisions_and_model_supplied_roots_without_changes() {
    use std::os::unix::fs::symlink;
    let root = Workspace::new();
    let outside = Workspace::new();
    fs::write(outside.0.join("victim"), b"external\n").unwrap();
    fs::write(root.0.join("repeat"), b"same\nsame\n").unwrap();
    symlink(&outside.0, root.0.join("external")).unwrap();
    symlink(outside.0.join("victim"), root.0.join("redirect")).unwrap();
    let result = run(
        Some(&root.0),
        vec![
            review(
                "link-parent",
                "*** Begin Patch\n*** Add File: external/new\n+x\n*** End Patch",
            ),
            review(
                "link-leaf",
                "*** Begin Patch\n*** Delete File: redirect\n*** End Patch",
            ),
            review(
                "outside",
                "*** Begin Patch\n*** Add File: ../escape\n+x\n*** End Patch",
            ),
            review(
                "prefix",
                "*** Begin Patch\n*** Add File: /escape\n+x\n*** End Patch",
            ),
            review(
                "admin",
                "*** Begin Patch\n*** Add File: .git/config\n+x\n*** End Patch",
            ),
            review(
                "collision",
                "*** Begin Patch\n*** Add File: new\n+x\n*** Update File: new\n*** Move to: repeat\n*** End Patch",
            ),
            review(
                "ambiguous",
                "*** Begin Patch\n*** Update File: repeat\n@@\n-same\n+new\n*** End Patch",
            ),
            json!({"id":"root", "version":1,"operation":"apply_patch","params":{
            "root":outside.0, "patchText":"*** Begin Patch\n*** Add File: new\n+x\n*** End Patch"}}),
        ],
    );
    assert_eq!(result.len(), 8);
    let expected = [
        ("link-parent", "path_outside_workspace"),
        ("link-leaf", "path_outside_workspace"),
        ("outside", "path_outside_workspace"),
        ("prefix", "path_outside_workspace"),
        ("admin", "path_outside_workspace"),
        ("collision", "conflict"),
        ("ambiguous", "ambiguous_context"),
        ("root", "invalid_patch"),
    ];
    for (reply, (id, code)) in result.iter().zip(expected) {
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], "error");
        assert_eq!(reply["error"]["code"], code);
    }
    assert_eq!(fs::read_dir(&root.0).unwrap().count(), 3);
    assert_eq!(fs::read_link(root.0.join("external")).unwrap(), outside.0);
    assert_eq!(
        fs::read_link(root.0.join("redirect")).unwrap(),
        outside.0.join("victim")
    );
    assert_eq!(fs::read(root.0.join("repeat")).unwrap(), b"same\nsame\n");
    assert_eq!(
        inventory(&outside.0),
        vec![("victim".into(), Some(b"external\n".to_vec()))]
    );
}

fn inventory(path: &Path) -> Vec<(String, Option<Vec<u8>>)> {
    fn visit(root: &Path, path: &Path, items: &mut Vec<(String, Option<Vec<u8>>)>) {
        for entry in fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let relative = path
                .strip_prefix(root)
                .unwrap()
                .to_str()
                .unwrap()
                .to_owned();
            if entry.file_type().unwrap().is_dir() {
                items.push((relative, None));
                visit(root, &path, items);
            } else {
                items.push((relative, Some(fs::read(path).unwrap())));
            }
        }
    }
    let mut items = Vec::new();
    visit(path, path, &mut items);
    items.sort();
    items
}

#[test]
fn explicit_trust_and_bounded_id_are_required_before_writing() {
    let root = Workspace::new();
    let add = "*** Begin Patch\n*** Add File: must-not-exist\n+body\n*** End Patch";
    for (workspace, trusted) in [
        (root.0.as_path(), false),
        (Path::new("/"), true),
        (Path::new("relative"), true),
    ] {
        let reply = run_with_opt_in(Some(workspace), trusted, vec![patch("denied", add)]);
        assert_eq!(reply[0]["error"]["code"], "permission_denied");
    }
    let reply = run(Some(&root.0), vec![patch(&"á".repeat(129), add)]);
    assert_eq!(reply[0]["error"]["code"], "invalid_request");
    assert!(inventory(&root.0).is_empty());
}

#[test]
fn approval_binds_patch_preimages_and_workspace() {
    let root = Workspace::new();
    let other = Workspace::new();
    for workspace in [&root, &other] {
        fs::write(workspace.0.join("file"), b"old\n").unwrap();
    }
    let text = "*** Begin Patch\n*** Update File: file\n@@\n-old\n+new\n*** End Patch";
    let different = text.replace("+new", "+another");
    let reply = run(
        Some(&root.0),
        vec![patch("no-approval", text), review("review", text)],
    );
    assert_eq!(reply[0]["error"]["code"], "approval_required");
    let preview = &reply[1];
    let request = approved("write", text, preview);
    assert_eq!(
        run(Some(&other.0), vec![request.clone()])[0]["error"]["code"],
        "stale_plan"
    );
    assert_eq!(
        run(
            Some(&root.0),
            vec![approved("different", &different, preview)]
        )[0]["error"]["code"],
        "stale_plan"
    );
    let file = root.0.join("file");
    let replacement = root.0.join("replacement");
    fs::write(&replacement, b"old\n").unwrap();
    fs::rename(replacement, &file).unwrap();
    assert_eq!(
        run(Some(&root.0), vec![request])[0]["error"]["code"],
        "stale_plan"
    );
    assert_eq!(fs::read(file).unwrap(), b"old\n");
    assert_eq!(fs::read(other.0.join("file")).unwrap(), b"old\n");
}

#[test]
fn oversized_diff_returns_no_approval_or_write() {
    let root = Workspace::new();
    fs::write(root.0.join("file"), "data\n".repeat(16_000)).unwrap();
    let text = "*** Begin Patch\n*** Delete File: file\n*** End Patch";
    let reply = run(Some(&root.0), vec![review("large", text)]);
    assert_eq!(reply[0]["error"]["code"], "limit_exceeded");
    assert!(reply[0].get("result").is_none());
    assert!(root.0.join("file").exists());
}

#[test]
fn formatter_output_is_reviewed_and_required_for_the_approved_plan() {
    use std::os::unix::fs::PermissionsExt;
    let root = Workspace::new();
    let formatters = Workspace::new();
    let formatter = formatters.0.join("fixture-rustfmt");
    fs::write(
        &formatter,
        b"#!/bin/sh\nIFS= read -r line || exit 9\nprintf '%s\\n' 'fn formatted() {}'\n",
    )
    .unwrap();
    fs::set_permissions(&formatter, fs::Permissions::from_mode(0o700)).unwrap();
    let text = "*** Begin Patch\n*** Add File: test.rs\n+fn  unformatted() {}\n*** End Patch";
    let shown = run_with_formatter(
        Some(&root.0),
        true,
        Some(&formatter),
        vec![review("review", text)],
    );
    assert!(
        shown[0]["result"]["diffs"][0]["diff"]
            .as_str()
            .unwrap()
            .contains("+fn formatted() {}")
    );
    assert!(inventory(&root.0).is_empty());
    let request = approved("apply", text, &shown[0]);
    let changed = run(Some(&root.0), vec![request.clone()]);
    assert_eq!(changed[0]["error"]["code"], "stale_plan");
    assert!(inventory(&root.0).is_empty());
    let applied = run_with_formatter(Some(&root.0), true, Some(&formatter), vec![request]);
    assert_eq!(applied[0]["result"]["diffs"], shown[0]["result"]["diffs"]);
    assert_eq!(
        fs::read(root.0.join("test.rs")).unwrap(),
        b"fn formatted() {}\n"
    );
}

#[test]
fn reviews_and_creates_shared_nested_parents_for_add_and_move() {
    let root = Workspace::new();
    fs::create_dir(root.0.join("existing")).unwrap();
    fs::write(root.0.join("source"), b"hello\r\n").unwrap();
    let text = concat!(
        "*** Begin Patch\n",
        "*** Add File: existing/docs/examples/new.txt\n+v1\n",
        "*** Update File: existing/docs/examples/new.txt\n@@\n-v1\n+v2\n",
        "*** Update File: source\n*** Move to: existing/docs/archive/old.txt\n",
        "*** End Patch"
    );
    let preview = &run(Some(&root.0), vec![review("review", text)])[0];
    let reviewed: Vec<_> = preview["result"]["diffs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["change"].clone())
        .collect();
    assert_eq!(
        reviewed,
        [
            json!({"kind":"created_directory","path":"existing/docs"}),
            json!({"kind":"created_directory","path":"existing/docs/archive"}),
            json!({"kind":"created_directory","path":"existing/docs/examples"}),
            json!({"kind":"added","path":"existing/docs/examples/new.txt"}),
            json!({"kind":"updated","path":"existing/docs/examples/new.txt"}),
            json!({"kind":"moved","from":"source","path":"existing/docs/archive/old.txt"}),
        ]
    );
    assert!(!root.0.join("existing/docs").exists());
    let rejected = &run(Some(&root.0), vec![patch("unapproved", text)])[0];
    assert_eq!(rejected["error"]["code"], "approval_required");
    assert!(!root.0.join("existing/docs").exists());
    let applied = &run(Some(&root.0), vec![approved("apply", text, preview)])[0];
    assert_eq!(applied["result"]["changes"], json!(reviewed), "{applied}");
    assert_eq!(
        fs::read(root.0.join("existing/docs/examples/new.txt")).unwrap(),
        b"v2\n"
    );
    assert_eq!(
        fs::read(root.0.join("existing/docs/archive/old.txt")).unwrap(),
        b"hello\r\n"
    );
    assert!(!root.0.join("source").exists());
}

#[test]
fn a_newly_existing_parent_invalidates_approval_without_writing_files() {
    let root = Workspace::new();
    let text = "*** Begin Patch\n*** Add File: docs/examples/file.txt\n+content\n*** End Patch";
    let preview = &run(Some(&root.0), vec![review("review", text)])[0];
    fs::create_dir(root.0.join("docs")).unwrap();
    let applied = &run(Some(&root.0), vec![approved("apply", text, preview)])[0];
    assert_eq!(applied["error"]["code"], "stale_plan", "{applied}");
    assert!(!root.0.join("docs/examples").exists());
}

#[test]
fn nested_targets_reject_invalid_parents_and_conflicting_planned_names() {
    let root = Workspace::new();
    fs::write(root.0.join("file"), b"original\n").unwrap();
    for variant in [
        "*** Add File: file/sub\n+x\n",
        "*** Add File: .git/sub/path\n+x\n",
        "*** Add File: new/leaf\n+x\n*** Add File: new\n+y\n",
        "*** Add File: new\n+x\n*** Add File: new/leaf\n+y\n",
        "*** Update File: missing/path\n@@\n-x\n+y\n",
    ] {
        let text =
            format!("*** Begin Patch\n*** Add File: absent/first\n+valid\n{variant}*** End Patch");
        let response = &run(Some(&root.0), vec![review("review", &text)])[0];
        assert_eq!(response["status"], "error", "{response}");
        assert!(!root.0.join("absent").exists());
        assert!(!root.0.join("new").exists());
    }
    assert_eq!(fs::read(root.0.join("file")).unwrap(), b"original\n");
}

#[test]
fn dedicated_mode_rejects_an_ordinary_directory_without_trusted_fallback() {
    let root = Workspace::new();
    let change = "*** Begin Patch\n*** Add File: created.txt\n+text\n*** End Patch";
    let old = run(Some(&root.0), vec![review("old", change)]).remove(0);
    let result = run_in_backend(
        Path::new(env!("CARGO_BIN_EXE_harmony")),
        Some(&root.0),
        Some("tmpfs"),
        None,
        vec![review("strict", change), approved("apply", change, &old)],
    );
    assert_eq!(result[0]["error"]["code"], "patch_boundary_unavailable");
    assert_eq!(result[1]["error"]["code"], "patch_boundary_unavailable");
    assert!(!root.0.join("created.txt").exists());
}

#[test]
#[ignore = "requires Bubblewrap, user namespaces and Linux with unique mount IDs"]
fn dedicated_tmpfs_confines_the_patch_to_its_filesystem() {
    const INNER: &str = "HARMONY_PATCH_PRIVATE_TMPFS_TEST";
    const PREVIOUS: &str = "HARMONY_PATCH_PREVIOUS_TMPFS_APPROVAL";
    const NESTED: &str = "HARMONY_PATCH_NESTED_TMPFS_TEST";
    if std::env::var_os(INNER).is_some() {
        let root = Path::new("/patch workspace");
        let outside = Path::new("/external");
        fs::write(outside.join("sentinel"), "untouched").unwrap();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("nested/note"), "inside\n").unwrap();
        let cross = fs::rename(root.join("nested"), outside.join("nested")).unwrap_err();
        assert_eq!(cross.kind(), std::io::ErrorKind::CrossesDevices);

        let binary = Path::new("/harmony");
        let change = "*** Begin Patch\n*** Update File: nested/note\n@@\n-inside\n+updated\n*** Add File: new/sub/created\n+inside\n*** End Patch";
        if std::env::var_os(NESTED).is_some() {
            let rejected = run_in_backend(
                binary,
                Some(root),
                Some("tmpfs"),
                None,
                vec![review("nested-mount", change)],
            )
            .remove(0);
            assert_eq!(rejected["error"]["code"], "patch_boundary_unavailable");
            assert_eq!(
                fs::read_to_string(root.join("nested/note")).unwrap(),
                "inside\n"
            );
            assert!(!root.join("new").exists());
            return;
        }
        let trusted = run_in_backend(
            binary,
            Some(root),
            Some("1"),
            None,
            vec![review("old", change)],
        )
        .remove(0);
        assert_eq!(trusted["status"], "ok", "{trusted}");
        let first = run_in_backend(
            binary,
            Some(root),
            Some("tmpfs"),
            None,
            vec![review("strict", change)],
        )
        .remove(0);
        assert_eq!(first["status"], "ok", "{first}");
        assert_eq!(first["result"]["confinement"], "dedicated_tmpfs");
        assert!(trusted["result"].get("confinement").is_none());
        if let Ok(previous) = std::env::var(PREVIOUS) {
            assert_ne!(first["result"]["approval"], previous);
            let stale = run_in_backend(
                binary,
                Some(root),
                Some("tmpfs"),
                None,
                vec![json!({
                    "id": "old-mount", "version": 1, "operation": "apply_patch",
                    "params": { "patchText": change, "approval": previous }
                })],
            )
            .remove(0);
            assert_eq!(stale["error"]["code"], "stale_plan");
            assert!(!root.join("new").exists());
            assert_eq!(
                fs::read_to_string(root.join("nested/note")).unwrap(),
                "inside\n"
            );
            println!("rejected replaced tmpfs");
            return;
        }
        assert_ne!(first["result"]["approval"], trusted["result"]["approval"]);
        let stale = run_in_backend(
            binary,
            Some(root),
            Some("tmpfs"),
            None,
            vec![approved("stale", change, &trusted)],
        )
        .remove(0);
        assert_eq!(stale["error"]["code"], "stale_plan");
        assert!(!root.join("new").exists());
        let refused = run_in_backend(
            binary,
            Some(&root.join("nested")),
            Some("tmpfs"),
            None,
            vec![review("subdirectory", change)],
        )
        .remove(0);
        assert_eq!(refused["error"]["code"], "patch_boundary_unavailable");
        let formatted = run_in_backend(
            binary,
            Some(root),
            Some("tmpfs"),
            Some(Path::new("/nowhere")),
            vec![review("formatter", change)],
        )
        .remove(0);
        assert_eq!(formatted["error"]["code"], "formatter_failed");
        fs::write(root.join("nested/note"), "operator edit\ninside\n").unwrap();
        let changed = run_in_backend(
            binary,
            Some(root),
            Some("tmpfs"),
            None,
            vec![approved("changed-source", change, &first)],
        )
        .remove(0);
        assert_eq!(changed["error"]["code"], "stale_plan");
        assert_eq!(
            fs::read_to_string(root.join("nested/note")).unwrap(),
            "operator edit\ninside\n"
        );
        assert!(!root.join("new").exists());

        fs::write(root.join("nested/note"), "inside\n").unwrap();
        let fresh = run_in_backend(
            binary,
            Some(root),
            Some("tmpfs"),
            None,
            vec![review("fresh", change)],
        )
        .remove(0);
        assert_eq!(fresh["result"]["confinement"], "dedicated_tmpfs");
        let done = run_in_backend(
            binary,
            Some(root),
            Some("tmpfs"),
            None,
            vec![approved("done", change, &fresh)],
        )
        .remove(0);
        assert_eq!(done["status"], "ok", "{done}");
        assert_eq!(done["result"]["confinement"], "dedicated_tmpfs");
        assert_eq!(
            fs::read_to_string(root.join("nested/note")).unwrap(),
            "updated\n"
        );
        assert_eq!(
            fs::read_to_string(root.join("new/sub/created")).unwrap(),
            "inside\n"
        );
        assert_eq!(
            fs::read_to_string(outside.join("sentinel")).unwrap(),
            "untouched"
        );
        assert_eq!(fs::read_dir(outside).unwrap().count(), 1);
        println!(
            "strict-approval:{}",
            first["result"]["approval"].as_str().unwrap()
        );
        return;
    }
    let host_test = std::env::current_exe().unwrap();
    let run_private_mount = |previous: Option<&str>, nested: bool| {
        let mut bwrap = Command::new("/usr/bin/bwrap");
        bwrap
            .args([
                "--clearenv",
                "--unshare-all",
                "--unshare-user",
                "--disable-userns",
                "--die-with-parent",
                "--ro-bind",
                "/usr",
                "/usr",
                "--symlink",
                "usr/lib",
                "/lib",
                "--symlink",
                "usr/lib64",
                "/lib64",
                "--proc",
                "/proc",
                "--tmpfs",
                "/patch workspace",
                "--tmpfs",
                "/external",
                "--chdir",
                "/",
                "--ro-bind",
                env!("CARGO_BIN_EXE_harmony"),
                "/harmony",
                "--ro-bind",
            ])
            .arg(&host_test)
            .args(["/fixture", "--setenv", INNER, "1"]);
        if let Some(previous) = previous {
            bwrap.args(["--setenv", PREVIOUS, previous]);
        }
        if nested {
            bwrap.args([
                "--tmpfs",
                "/patch workspace/unrelated-mount",
                "--setenv",
                NESTED,
                "1",
            ]);
        }
        let output = bwrap
            .args([
                "--",
                "/fixture",
                "--ignored",
                "--exact",
                "dedicated_tmpfs_confines_the_patch_to_its_filesystem",
                "--nocapture",
            ])
            .output()
            .unwrap();
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(
            output.status.success(),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        stdout
    };
    let original = run_private_mount(None, false);
    let approval = original
        .lines()
        .find_map(|line| line.split_once("strict-approval:").map(|(_, token)| token))
        .expect("the first mount must produce an approval");
    let replacement = run_private_mount(Some(approval), false);
    run_private_mount(None, true);
    assert!(
        replacement.contains("rejected replaced tmpfs"),
        "{replacement}"
    );
}

#[test]
fn preview_suggests_a_unique_location_without_applying_fuzzy_context() {
    let root = Workspace::new();
    let patch = "*** Begin Patch\n*** Update File: note\n@@\n-\"old\"\n+new\n*** End Patch";
    fs::write(root.0.join("note"), "header\n  “old”  \n").unwrap();
    let before = inventory(&root.0);
    let result = run(Some(&root.0), vec![review("near", patch)]);
    assert_eq!(result[0]["error"]["code"], "context_mismatch");
    assert_eq!(
        result[0]["error"]["data"],
        json!({"path":"note","line":3,"candidate_line":2})
    );
    assert_eq!(inventory(&root.0), before);
    fs::write(root.0.join("note"), "header\n\"old\"\n").unwrap();
    let exact = run(Some(&root.0), vec![review("exact", patch)]);
    fs::write(root.0.join("note"), "header\n  “old”  \n").unwrap();
    let result = run(Some(&root.0), vec![approved("changed", patch, &exact[0])]);
    assert_eq!(result[0]["error"]["code"], "context_mismatch");
    assert!(result[0]["error"]["data"].get("candidate_line").is_none());
    assert_eq!(inventory(&root.0), before);
    fs::write(root.0.join("note"), "“old”\n “old”\n").unwrap();
    let result = run(Some(&root.0), vec![review("ambiguous-near", patch)]);
    assert_eq!(result[0]["error"]["code"], "context_mismatch");
    assert!(result[0]["error"]["data"].get("candidate_line").is_none());
}
