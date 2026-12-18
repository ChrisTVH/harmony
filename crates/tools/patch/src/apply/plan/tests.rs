use crate::apply::report::Change;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::{execute::Step, *};
use crate::apply::filesystem::Root;

pub(super) struct Workspace(pub(super) PathBuf);
impl Workspace {
    pub(super) fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-plan-{}-{}",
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

#[test]
fn revalidates_all_originals_before_creating_any_file() {
    let workspace = Workspace::new();
    fs::write(workspace.0.join("before"), b"old\n").unwrap();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let plan = Plan::build(&root.reader(), parser::parse("*** Begin Patch\n*** Add File: new\n+ok\n*** Update File: before\n@@\n-old\n+after\n*** End Patch").ok().unwrap(), false).ok().unwrap();
    fs::write(workspace.0.join("before"), b"changed outside Harmony\n").unwrap();
    let error = plan
        .commit(&root, |_| panic!("started committing a stale plan"))
        .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(
        fs::read(workspace.0.join("before")).unwrap(),
        b"changed outside Harmony\n"
    );
    assert!(!workspace.0.join("new").exists());
}

#[test]
fn reports_an_applied_prefix_and_both_halves_of_a_partial_move() {
    use std::os::unix::fs::PermissionsExt;
    let workspace = Workspace::new();
    let source = workspace.0.join("source");
    fs::write(&source, b"\xef\xbb\xbfmove me\r\n").unwrap();
    fs::set_permissions(&source, fs::Permissions::from_mode(0o4750)).unwrap();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let plan = Plan::build(&root.reader(), parser::parse("*** Begin Patch\n*** Add File: first\n+done\n*** Update File: source\n*** Move to: dest\n*** End Patch").ok().unwrap(), false).ok().unwrap();
    let error = plan
        .commit(&root, |step| {
            if step == Step::MoveSource {
                Err(FsError::Io)
            } else {
                Ok(())
            }
        })
        .unwrap_err();
    assert_eq!(error.code, "partial_apply");
    assert_eq!(
        error.data.unwrap(),
        json!({"completed":[{"kind":"added","path":"first"}], "failed":{
            "step":"move_source", "change":{"kind":"moved","from":"source","path":"dest"},
            "code":"io_error","path":"source","destination_written":true
        }})
    );
    assert_eq!(fs::read(workspace.0.join("first")).unwrap(), b"done\n");
    let dest = workspace.0.join("dest");
    assert_eq!(fs::read(&dest).unwrap(), fs::read(&source).unwrap());
    assert_eq!(
        fs::metadata(dest).unwrap().permissions().mode() & 0o7777,
        0o750
    );
}

#[test]
fn rejects_oversized_source_and_destination_before_review() {
    let path = "x".repeat(MAX_PATH_BYTES + 1);
    for body in [
        format!("*** Add File: {path}\n+text"),
        format!("*** Update File: src\n*** Move to: {path}"),
    ] {
        let patch = format!("*** Begin Patch\n{body}\n*** End Patch");
        assert_eq!(parse_patch(&patch).err().unwrap().code, "limit_exceeded");
    }
}

#[test]
fn budget_rejection_does_not_apply_a_prefix() {
    let workspace = Workspace::new();
    let before = vec![b'x'; MAX_FILE_BYTES];
    let mut patch = String::from("*** Begin Patch\n*** Add File: new\n+first\n");
    for index in 0..9 {
        fs::write(workspace.0.join(format!("file-{index}")), &before).unwrap();
        patch.push_str(&format!("*** Delete File: file-{index}\n"));
    }
    patch.push_str("*** End Patch");
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let Err(error) = prepare(&root.reader(), &patch) else {
        panic!("oversized plan was accepted");
    };
    assert_eq!(error.code, "limit_exceeded");
    assert!(!workspace.0.join("new").exists());
    assert_eq!(fs::read_dir(&workspace.0).unwrap().count(), 9);
    assert_eq!(fs::read(workspace.0.join("file-0")).unwrap(), before);
}

#[test]
fn preparation_is_read_only_and_execution_is_a_separate_step() {
    let workspace = Workspace::new();
    let path = workspace.0.join("note");
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let plan = prepare(
        &root.reader(),
        "*** Begin Patch\n*** Add File: note\n+draft\n*** End Patch",
    )
    .ok()
    .unwrap();
    assert!(!path.exists());
    let applied = plan
        .commit(&root, |_| Ok(()))
        .unwrap_or_else(|error| panic!("commit failed: {}", error.code));
    assert_eq!(
        applied.changes,
        [Change::Added {
            path: "note".into()
        }]
    );
    assert_eq!(fs::read(path).unwrap(), b"draft\n");
}

#[test]
fn late_context_mismatch_leaves_the_entire_workspace_unchanged() {
    let workspace = Workspace::new();
    let existing = workspace.0.join("existing");
    fs::write(&existing, b"original\n").unwrap();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let patch = concat!(
        "*** Begin Patch\n",
        "*** Add File: new\n",
        "+valid earlier operation\n",
        "*** Update File: existing\n",
        "@@\n",
        "-wrong preimage\n",
        "+replacement\n",
        "*** End Patch",
    );
    let Err(error) = prepare(&root.reader(), patch) else {
        panic!("invalid later context was accepted");
    };
    assert_eq!(error.code, "context_mismatch");
    assert!(!workspace.0.join("new").exists());
    assert_eq!(fs::read(existing).unwrap(), b"original\n");
    assert_eq!(fs::read_dir(&workspace.0).unwrap().count(), 1);
}

#[test]
fn rejects_default_acl_before_creating_any_planned_file() {
    use rustix::fs::{XattrFlags, setxattr};
    let workspace = Workspace::new();
    let controlled = workspace.0.join("acl");
    fs::create_dir(&controlled).unwrap();
    // Linux POSIX ACL xattr: version 2, with a named user and an explicit mask.
    let mut acl = 2u32.to_le_bytes().to_vec();
    for (tag, permissions, id) in [
        (1u16, 7u16, u32::MAX),
        (2, 5, 65_534),
        (4, 5, u32::MAX),
        (16, 5, u32::MAX),
        (32, 0, u32::MAX),
    ] {
        acl.extend(tag.to_le_bytes());
        acl.extend(permissions.to_le_bytes());
        acl.extend(id.to_le_bytes());
    }
    setxattr(
        &controlled,
        "system.posix_acl_default",
        &acl,
        XattrFlags::empty(),
    )
    .unwrap();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let Err(error) = prepare(
        &root.reader(),
        "*** Begin Patch\n*** Add File: first\n+ok\n*** Add File: acl/second\n+blocked\n*** End Patch",
    ) else {
        panic!("accepted a plan under a default ACL");
    };
    assert_eq!(error.code, "permission_denied");
    assert!(!workspace.0.join("first").exists());
    assert!(!controlled.join("second").exists());
}

#[test]
fn preserves_distinct_case_variants_on_a_bytewise_directory() {
    let workspace = Workspace::new();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let plan = prepare(
        &root.reader(),
        "*** Begin Patch\n*** Add File: Note\n+upper\n*** Add File: note\n+lower\n*** End Patch",
    )
    .ok()
    .unwrap();
    plan.commit(&root, |_| Ok(()))
        .unwrap_or_else(|error| panic!("commit failed: {}", error.code));
    assert_eq!(fs::read(workspace.0.join("Note")).unwrap(), b"upper\n");
    assert_eq!(fs::read(workspace.0.join("note")).unwrap(), b"lower\n");
}

#[test]
fn directory_creation_is_part_of_the_reported_applied_prefix() {
    let workspace = Workspace::new();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let plan = prepare(
        &root.reader(),
        "*** Begin Patch\n*** Add File: a/b/file\n+text\n*** End Patch",
    )
    .ok()
    .unwrap();
    let error = plan
        .commit(&root, |step| {
            if step == Step::Write {
                Err(FsError::Io)
            } else {
                Ok(())
            }
        })
        .unwrap_err();
    assert_eq!(error.code, "partial_apply");
    assert_eq!(
        error.data.unwrap()["completed"],
        json!([
            {"kind":"created_directory","path":"a"}, {"kind":"created_directory","path":"a/b"}
        ])
    );
    assert!(workspace.0.join("a/b").is_dir());
    assert!(!workspace.0.join("a/b/file").exists());
}

#[test]
fn refuses_to_plan_a_replacement_that_would_discard_an_xattr() {
    use rustix::fs::{XattrFlags, setxattr};
    let workspace = Workspace::new();
    let file = workspace.0.join("notebook");
    fs::write(&file, b"original\n").unwrap();
    setxattr(&file, "user.harmony_test", b"keep", XattrFlags::empty()).unwrap();
    let root = Root::open(&workspace.0, false).ok().unwrap();
    let result = prepare(
        &root.reader(),
        "*** Begin Patch\n*** Add File: untouched\n+first\n*** Update File: notebook\n@@\n-original\n+revised\n*** End Patch",
    );
    let Err(error) = result else {
        panic!("xattr must be preserved or rejected");
    };
    assert_eq!(error.code, "permission_denied");
    assert!(!workspace.0.join("untouched").exists());
    assert_eq!(fs::read(file).unwrap(), b"original\n");
}

#[test]
fn external_planner_accepts_one_exact_update_and_never_mutates_on_preview() {
    let workspace = Workspace::new();
    let path = workspace.0.join("source");
    fs::write(&path, "before\n").unwrap();
    let patch = "*** Begin Patch\n*** Update File: source\n@@\n-before\n+after\n*** End Patch";
    let root = Root::open(&workspace.0, false).unwrap();
    let run = |approval| {
        reviewed_plan(
            &workspace.0,
            patch,
            vec![external_update(patch).ok().unwrap()],
            None,
            approval,
            &root,
            (true, true),
            None,
        )
    };
    let Outcome::Preview(preview) = run(None).ok().unwrap() else {
        panic!("expected a preview");
    };
    assert!(preview.review_required);
    assert_eq!(fs::read_to_string(&path).unwrap(), "before\n");
    let Outcome::Preview(ordinary) = reviewed_plan(
        &workspace.0,
        patch,
        vec![external_update(patch).ok().unwrap()],
        None,
        None,
        &root,
        (true, false),
        None,
    )
    .ok()
    .unwrap() else {
        panic!("expected an ordinary preview");
    };
    assert_ne!(preview.approval, ordinary.approval);
    assert!(run(Some(&ordinary.approval)).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "before\n");
    assert!(matches!(
        run(Some(&preview.approval)).ok().unwrap(),
        Outcome::Applied(_)
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "after\n");
    assert!(run(Some(&preview.approval)).is_err());
}

#[test]
fn external_planner_rejects_out_of_scope_actions() {
    for body in [
        "*** Add File: source\n+after",
        "*** Delete File: source",
        "*** Update File: source\n*** Move to: destination",
        "*** Update File: source\n@@\n-before\n+after\n*** Delete File: another",
        "*** Update File: .pi/private\n@@\n-before\n+after",
        "*** Update File: ../outside\n@@\n-before\n+after",
    ] {
        assert!(external_update(&format!("*** Begin Patch\n{body}\n*** End Patch")).is_err());
    }
}

#[test]
fn external_open_requires_the_physical_root_before_any_planning() {
    use std::os::unix::fs::MetadataExt;
    let workspace = Workspace::new();
    let other = Workspace::new();
    let file = workspace.0.join("source");
    fs::write(&file, "unchanged\n").unwrap();
    let identity = |path: &Path| {
        let metadata = path.metadata().unwrap();
        [metadata.dev(), metadata.ino()]
    };
    assert!(matches!(
        Root::open_external(&workspace.0, identity(&other.0)),
        Err(FsError::Conflict)
    ));
    assert!(Root::open_external(&workspace.0, identity(&workspace.0)).is_ok());
    assert_eq!(fs::read_to_string(file).unwrap(), "unchanged\n");
}
