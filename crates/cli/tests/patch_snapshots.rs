#![cfg(target_os = "linux")]

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
};

const PROFILE: &str = r#"{"profile":"fixture","profiles":{"fixture":[{"action":"read","resource":"*","effect":"allow"},{"action":"patch.apply","resource":"*","effect":"ask"}]}}"#;

struct Fixture {
    home: PathBuf,
    root: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let home = std::env::temp_dir().join(format!(
            "harmony-snapshot-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&home).unwrap();
        let home = home.canonicalize().unwrap();
        let root = home.join("project");
        fs::create_dir(&root).unwrap();
        Self { home, root }
    }
    fn request(&self, private: bool, operation: &str, params: Value) -> Value {
        let mut command = Command::new(env!("CARGO_BIN_EXE_harmony"));
        if private {
            command.arg("--operator-patch-snapshots");
        }
        let mut child = command
            .env_clear()
            .env("HOME", &self.home)
            .env("HARMONY_READ_ROOT", &self.root)
            .env("HARMONY_APPLY_PATCH_ROOT", &self.root)
            .env("HARMONY_REQUIRE_READ_ROOT", "1")
            .env("HARMONY_APPLY_PATCH_TRUSTED", "1")
            .env("HARMONY_PERMISSION_RULES", PROFILE)
            .current_dir(&self.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{}", json!({
            "id": "snapshot-fixture", "version":1, "operation":operation, "params":params, "require_policy":true
        })).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(result["id"], "snapshot-fixture");
        result
    }
    fn patch(&self, text: &str, turn: &str) -> Value {
        let preview = self.request(false, "patch.preview", json!({"patchText":text}));
        assert!(preview["result"]["approval"].is_string(), "{preview}");
        self.request(true, "patch.snapshot.apply", json!({
            "sessionId":"fixture", "turnId":turn, "patchText":text, "approval":preview["result"]["approval"]
        }))
    }
    fn preview(&self, turn: &str) -> Value {
        self.request(
            true,
            "patch.snapshot.preview",
            json!({"sessionId":"fixture","turnId":turn}),
        )
    }
    fn undo(&self, turn: &str, approval: &Value) -> Value {
        self.request(
            true,
            "patch.snapshot.undo",
            json!({"sessionId":"fixture","turnId":turn,"approval":approval}),
        )
    }
    fn journal(&self) -> PathBuf {
        self.home
            .join(".pi/harmony/sessions/.snapshots/fixture/journal.json")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.home).unwrap();
    }
}

#[test]
fn rolls_back_an_exact_turn_and_keeps_later_operator_edits() {
    let fixture = Fixture::new();
    let existing = fixture.root.join("existing");
    let deleted = fixture.root.join("deleted");
    let moved_to = fixture.root.join("nested/moved");
    let added = fixture.root.join("added");
    fs::write(&existing, "before\n").unwrap();
    fs::write(&deleted, "from deletion\n").unwrap();
    fs::set_permissions(&deleted, fs::Permissions::from_mode(0o640)).unwrap();
    let first = fixture.patch("*** Begin Patch\n*** Update File: existing\n@@\n-before\n+middle\n*** Delete File: deleted\n*** Add File: added\n+added\n*** End Patch", "turn");
    assert!(first["result"]["changes"].is_array(), "{first}");
    let second = fixture.patch("*** Begin Patch\n*** Update File: existing\n*** Move to: nested/moved\n@@\n-middle\n+after\n*** End Patch", "turn");
    assert!(second["result"]["changes"].is_array(), "{second}");
    let journal = fixture.journal();
    assert_eq!(fs::metadata(&journal).unwrap().mode() & 0o777, 0o600);
    assert_eq!(
        fs::metadata(journal.parent().unwrap()).unwrap().mode() & 0o777,
        0o700
    );

    let preview = fixture.preview("turn");
    assert_eq!(preview["result"]["status"], "ready", "{preview}");
    assert_eq!(
        preview["result"]["paths"],
        json!(["added", "deleted", "existing", "nested/moved"])
    );
    assert!(!preview.to_string().contains("from deletion"));
    let approval = &preview["result"]["approval"];
    fs::write(&moved_to, "operator edit\n").unwrap();
    let blocked = fixture.undo("turn", approval);
    assert_eq!(blocked["error"]["code"], "snapshot_conflict", "{blocked}");
    assert_eq!(fs::read_to_string(&moved_to).unwrap(), "operator edit\n");
    assert!(!existing.exists() && !deleted.exists() && added.exists());

    fs::write(&moved_to, "after\n").unwrap();
    let second_preview = fixture.preview("turn");
    assert_eq!(
        second_preview["result"]["status"], "ready",
        "{second_preview}"
    );
    let approved = &second_preview["result"]["approval"];
    let applied = fixture.undo("turn", approved);
    assert_eq!(applied["result"]["status"], "undone", "{applied}");
    assert_eq!(fs::read_to_string(&existing).unwrap(), "before\n");
    assert_eq!(fs::read_to_string(&deleted).unwrap(), "from deletion\n");
    assert_eq!(fs::metadata(&deleted).unwrap().mode() & 0o777, 0o640);
    assert!(!moved_to.exists() && !added.exists());
    assert_eq!(
        fixture.undo("turn", approved)["error"]["code"],
        "snapshot_unresolved"
    );
}

#[test]
fn refuses_public_access_pending_entries_and_out_of_order_turns() {
    let fixture = Fixture::new();
    let public = fixture.request(
        false,
        "patch.snapshot.preview",
        json!({"sessionId":"fixture", "turnId":"first"}),
    );
    assert_eq!(public["error"]["code"], "unknown_operation", "{public}");
    assert_eq!(fixture.preview("first")["result"]["status"], "none");
    let first = fixture.patch(
        "*** Begin Patch\n*** Add File: first\n+one\n*** End Patch",
        "first",
    );
    assert!(first["result"]["changes"].is_array(), "{first}");
    let second = fixture.patch(
        "*** Begin Patch\n*** Add File: second\n+two\n*** End Patch",
        "second",
    );
    assert!(second["result"]["changes"].is_array(), "{second}");
    assert_eq!(
        fixture.preview("first")["error"]["code"],
        "snapshot_conflict"
    );
    let journal = fixture.journal();
    // Synthetic incomplete record: no simulated filesystem mutation is required.
    let mut record: Value = serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
    record["records"][1]["state"] = json!("preparing");
    fs::write(&journal, serde_json::to_vec(&record).unwrap()).unwrap();
    assert_eq!(
        fixture.preview("second")["error"]["code"],
        "snapshot_unresolved"
    );
    assert_eq!(
        fs::read_to_string(fixture.root.join("second")).unwrap(),
        "two\n"
    );
}

#[test]
fn bounds_the_union_of_paths_before_publishing_another_patch() {
    let fixture = Fixture::new();
    for start in [0, 24] {
        let mut patch = String::from("*** Begin Patch\n");
        for index in start..start + 24 {
            patch.push_str(&format!("*** Add File: file-{index}\n+x\n"));
        }
        patch.push_str("*** End Patch");
        let result = fixture.patch(&patch, "turn");
        assert!(result["result"]["changes"].is_array(), "{result}");
    }
    let repeat = fixture.patch(
        "*** Begin Patch\n*** Update File: file-0\n@@\n-x\n+y\n*** End Patch",
        "turn",
    );
    assert!(repeat["result"]["changes"].is_array(), "{repeat}");
    let original = fs::read(fixture.journal()).unwrap();
    let refused = fixture.patch(
        "*** Begin Patch\n*** Add File: extra\n+x\n*** End Patch",
        "turn",
    );
    assert_eq!(refused["error"]["code"], "snapshot_limit", "{refused}");
    assert!(!fixture.root.join("extra").exists());
    assert_eq!(fs::read(fixture.journal()).unwrap(), original);
    assert_eq!(
        fixture.preview("turn")["result"]["paths"]
            .as_array()
            .unwrap()
            .len(),
        48
    );
}
