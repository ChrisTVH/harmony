#![cfg(all(target_os = "linux", feature = "sqlite"))]

mod support;

use harmony_storage::{Error, Key, MAX_VALUE_BYTES, MemoryStore, ProjectKnowledge};
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    path::Path,
    process::{Command, Stdio},
};
use support::Home;

fn git(root: &Path, args: &[&str]) -> bool {
    Command::new("/usr/bin/git")
        .current_dir(root)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success()
}

#[test]
fn knowledge_is_project_local_and_leaves_global_limits_unchanged() {
    let home = Home::new();
    let a = home.path().join("project-a");
    let b = home.path().join("project-b");
    fs::create_dir(&a).unwrap();
    fs::create_dir(&b).unwrap();
    let id = Key::parse("plan-long").unwrap();
    assert!(ProjectKnowledge::open_existing(&a, true).unwrap().is_none());
    assert!(!a.join(".harmony").exists());
    let db = ProjectKnowledge::open(&a).unwrap();
    let contents = "é".repeat(200_000);
    let first = db.records().put(&id, &contents, None).unwrap();
    let reopened = ProjectKnowledge::open_existing(&a, true).unwrap().unwrap();
    assert_eq!(
        reopened.records().get(&id).unwrap().unwrap().value,
        contents
    );
    assert!(
        reopened
            .records()
            .put(&id, "readonly", Some(&first))
            .is_err()
    );
    assert!(
        ProjectKnowledge::open(&b)
            .unwrap()
            .records()
            .get(&id)
            .unwrap()
            .is_none()
    );
    let next = db.records().put(&id, "updated", Some(&first)).unwrap();
    assert!(matches!(
        db.records().put(&id, "stale", Some(&first)),
        Err(Error::Conflict)
    ));
    assert_eq!(db.records().get(&id).unwrap().unwrap().revision, next);
    assert_eq!(fs::read(a.join(".harmony/.gitignore")).unwrap(), b"/*\n");
    assert_eq!(
        fs::metadata(a.join(".harmony")).unwrap().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(a.join(".harmony/knowledge.sqlite3"))
            .unwrap()
            .mode()
            & 0o777,
        0o600
    );
    assert!(!home.path().join("storage").exists());
    let global = MemoryStore::open(home.path()).unwrap();
    assert!(matches!(
        global
            .memory()
            .put(&id, &"x".repeat(MAX_VALUE_BYTES + 1), None),
        Err(Error::Limit)
    ));
    let s = home.path().join("different-project");
    fs::create_dir(&s).unwrap();
    drop(ProjectKnowledge::open(&s).unwrap());
    fs::copy(
        home.path().join("storage/state.sqlite3"),
        s.join(".harmony/knowledge.sqlite3"),
    )
    .unwrap();
    assert!(matches!(
        ProjectKnowledge::open_existing(&s, true),
        Err(Error::InvalidDatabase)
    ));
}

#[test]
fn project_store_does_not_overwrite_untrusted_or_tracked_paths() {
    let home = Home::new();
    let root = home.path().join("project");
    let outside = home.path().join("outside");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&outside).unwrap();
    let folder = root.join(".harmony");
    symlink(&outside, &folder).unwrap();
    assert!(matches!(
        ProjectKnowledge::open(&root),
        Err(Error::UnsafeLocation)
    ));
    assert!(!outside.join("knowledge.sqlite3").exists());
    fs::remove_file(&folder).unwrap();
    assert!(git(&root, &["init", "-q"]));
    drop(ProjectKnowledge::open(&root).unwrap());
    assert!(git(
        &root,
        &["check-ignore", "-q", "--", ".harmony/knowledge.sqlite3-wal"]
    ));
    let filename = folder.join("knowledge.sqlite3");
    let bytes = fs::read(&filename).unwrap();
    assert!(git(
        &root,
        &["add", "-f", "--", ".harmony/knowledge.sqlite3"]
    ));
    assert!(matches!(
        ProjectKnowledge::open(&root),
        Err(Error::UnsafeLocation)
    ));
    assert!(matches!(
        ProjectKnowledge::open_existing(&root, true),
        Err(Error::UnsafeLocation)
    ));
    assert_eq!(fs::read(&filename).unwrap(), bytes);
    assert!(git(
        &root,
        &["rm", "--cached", "-q", "--", ".harmony/knowledge.sqlite3"]
    ));
    fs::write(folder.join(".gitignore"), "# custom rule\n").unwrap();
    fs::set_permissions(folder.join(".gitignore"), fs::Permissions::from_mode(0o600)).unwrap();
    assert!(matches!(
        ProjectKnowledge::open(&root),
        Err(Error::UnsafeLocation)
    ));
    assert_eq!(
        fs::read(folder.join(".gitignore")).unwrap(),
        b"# custom rule\n"
    );
}

#[test]
fn concurrent_writers_cannot_both_replace_the_same_revision() {
    let home = Home::new();
    let path = home.path().join("project");
    fs::create_dir(&path).unwrap();
    let key = Key::parse("todo-shared").unwrap();
    let revision = ProjectKnowledge::open(&path)
        .unwrap()
        .records()
        .put(&key, "original", None)
        .unwrap();
    let gate = std::sync::Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let attempt = |value| {
            let db = ProjectKnowledge::open_existing(&path, false)
                .unwrap()
                .unwrap();
            gate.wait();
            db.records().put(&key, value, Some(&revision))
        };
        let a = scope.spawn(move || attempt("first"));
        let b = scope.spawn(move || attempt("second"));
        [a.join().unwrap(), b.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|result| matches!(result, Err(Error::Conflict)))
            .count(),
        1
    );
}

#[test]
fn overview_counts_all_readable_records_and_separates_archives() {
    let home = Home::new();
    let project = home.path().join("project");
    fs::create_dir(&project).unwrap();
    assert!(
        ProjectKnowledge::open_existing(&project, true)
            .unwrap()
            .is_none()
    );
    assert!(!project.join(".harmony").exists());

    let db = ProjectKnowledge::open(&project).unwrap();
    for id in 0..40 {
        let key = Key::parse(&format!("note-{id}")).unwrap();
        db.records()
            .put(
                &key,
                r#"{"content":{"title":"private","body":"not for the sidebar"}}"#,
                None,
            )
            .unwrap();
    }
    let archived = Key::parse("note-archive").unwrap();
    let revision = db
        .records()
        .put(
            &archived,
            r#"{"content":{"title":"archive","body":"private"}}"#,
            None,
        )
        .unwrap();
    db.archive(&archived, &revision).unwrap();
    for (key, value) in [
        ("plan-absent", r#"{"content":{"title":"Legacy draft"}}"#),
        (
            "plan-ready",
            r#"{"native":{"approved_revision":"fixture","pending_review":false}}"#,
        ),
        (
            "plan-review",
            r#"{"native":{"approved_revision":"fixture","pending_review":true}}"#,
        ),
        (
            "task-a",
            r#"{"content":{"state":"in_progress","plan":"ready"}}"#,
        ),
        ("task-b", r#"{"content":{"state":"completed"}}"#),
        (
            "task-c",
            r#"{"content":{"state":"pending","plan":"hidden"}}"#,
        ),
    ] {
        db.records()
            .put(&Key::parse(key).unwrap(), value, None)
            .unwrap();
    }
    let read = ProjectKnowledge::open_existing(&project, true)
        .unwrap()
        .unwrap();
    let allow = |family: &str, id: &str, plan: Option<&str>, _| {
        !(family == "note" && id == "17") && plan != Some("hidden")
    };
    let overview = read.overview(true, allow).unwrap();
    assert_eq!((overview.notes, overview.archived_notes), (39, 1));
    assert_eq!(
        (
            overview.plans_draft,
            overview.plans_approved,
            overview.plans_revision_pending
        ),
        (1, 1, 1)
    );
    assert_eq!(
        (
            overview.tasks_pending,
            overview.tasks_in_progress,
            overview.tasks_completed
        ),
        (0, 1, 1)
    );
    assert_eq!(read.overview(false, allow).unwrap().archived_notes, 0);
}
