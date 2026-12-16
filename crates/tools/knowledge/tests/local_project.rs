#![cfg(target_os = "linux")]

use harmony_knowledge::dispatch;
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "harmony-knowledge-local-{}-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn dispatch_accepts_a_full_size_plan_only_in_its_project() {
    let fixture = Fixture::new();
    let a = fixture.0.join("a");
    let b = fixture.0.join("b");
    fs::create_dir(&a).unwrap();
    fs::create_dir(&b).unwrap();
    let id = json!({"kind":"plan","slug":"release"});
    let text = "é".repeat(200_000);
    let set =
        |body: &str| json!({"action":"set","id":id,"content":{"title":"Release","body":body}});
    let show = || json!({"action":"show","id":id});
    let rejected = dispatch(&fixture.0, &a, set(&format!("{text}x")), || Ok(()));
    assert_eq!(rejected.err().unwrap().code, "knowledge_invalid");
    assert!(!a.join(".harmony").exists());
    assert!(dispatch(&fixture.0, &a, set(&text), || Ok(())).is_ok());
    let found = dispatch(&fixture.0, &a, show(), || Ok(())).ok().unwrap();
    assert_eq!(found["content"]["body"], Value::from(text));
    assert_eq!(
        dispatch(&fixture.0, &b, show(), || Ok(()))
            .err()
            .unwrap()
            .code,
        "knowledge_missing"
    );
    assert!(a.join(".harmony/knowledge.sqlite3").is_file());
    assert!(!b.join(".harmony").exists());
    assert!(!fixture.0.join(".pi/harmony/storage").exists());
}

#[test]
fn project_search_is_bounded_revision_safe_and_archive_aware() {
    use harmony_storage::{Error, Key, ProjectKnowledge, Revision};

    let fixture = Fixture::new();
    let project = fixture.0.join("a");
    let other = fixture.0.join("b");
    fs::create_dir(&project).unwrap();
    fs::create_dir(&other).unwrap();
    let call = |root: &std::path::Path, args| {
        dispatch(&fixture.0, root, args, || Ok(())).unwrap_or_else(|error| panic!("{}", error.code))
    };
    let search = |query: &str| call(&project, json!({"action":"search","query": query}));
    let id = json!({"kind":"note","slug":"index"});
    assert_eq!(search("archiv*")["items"], json!([]));
    assert!(!project.join(".harmony").exists());
    let create =
        |id, body| json!({"action":"set","id":id,"content":{"title":"Diseño","body":body}});
    let inserted = call(
        &project,
        create(id.clone(), "Planeación: archivar y archivado"),
    );
    let revision = Revision::parse(inserted["revision"].as_str().unwrap()).unwrap();
    let hit = &search("\"planeacion\" - archiv*")["items"][0];
    assert_eq!(hit["type"], "note");
    assert_eq!(hit["id"], "index");
    assert_eq!(hit["title"], "Diseño");
    assert!(hit["snippet"].as_str().unwrap().contains("Planeación"));
    assert_eq!(search("archivar OR inexistente")["items"], json!([]));
    assert_eq!(
        call(&other, json!({"action":"search","query":"planeacion"}))["items"],
        json!([])
    );

    let db = ProjectKnowledge::open_existing(&project, false)
        .unwrap()
        .unwrap();
    let key = Key::parse("note-index").unwrap();
    let records = db.records();
    let failed: Result<(), Error> = records.atomic(|| {
        db.archive(&key, &revision)?;
        Err(Error::Conflict)
    });
    assert!(matches!(failed, Err(Error::Conflict)));
    assert_eq!(search("archiv*")["items"].as_array().unwrap().len(), 1);
    let family = Key::parse("note-").unwrap();
    let archived = db.archive(&key, &revision).unwrap();
    assert_eq!(db.active_count(&family).unwrap(), 0);
    assert_eq!(call(&project, json!({"action":"list"}))["items"], json!([]));
    db.rebuild_search().unwrap();
    assert_eq!(search("archiv*")["items"], json!([]));
    assert!(matches!(
        db.restore(&key, &revision, &family, 1),
        Err(Error::Conflict)
    ));
    call(
        &project,
        create(json!({"kind":"note","slug":"fills-quota"}), "Other note"),
    );
    assert!(matches!(
        db.restore(&key, &archived, &family, 1),
        Err(Error::Limit)
    ));
    assert_eq!(db.active_count(&family).unwrap(), 1);
    assert_eq!(search("planeacion")["items"], json!([]));
    db.restore(&key, &archived, &family, 2).unwrap();
    assert_eq!(db.active_count(&family).unwrap(), 2);
    assert_eq!(
        search("planeacio\u{301}n")["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let current = records.get(&key).unwrap().unwrap().revision;
    let mut edit = create(id.clone(), "Public release");
    edit["expected"] = json!(current.as_str());
    let changed = call(&project, edit);
    assert_eq!(search("planeacion")["items"], json!([]));
    assert_eq!(search("release")["items"][0]["id"], "index");
    call(
        &project,
        json!({"action":"remove","id":id,"expected":changed["revision"]}),
    );
    assert_eq!(search("release")["items"], json!([]));
    for i in 0..12 {
        call(
            &project,
            create(
                json!({"kind":"plan","slug":format!("release-{i}")}),
                "release",
            ),
        );
    }
    let evidence = json!({"kind":"evidence","slug":"only-evidence"});
    let mut input = create(evidence, "neverindexed");
    input["content"]["reference"] = json!("docs/setup.md");
    call(&project, input);
    assert_eq!(search("neverindexed")["items"], json!([]));
    db.optimize_search().unwrap();
    assert_eq!(search("release")["items"].as_array().unwrap().len(), 10);
}

#[test]
fn search_excerpt_preserves_a_match_after_a_long_token() {
    let fixture = Fixture::new();
    let body = format!("{} planeación con notas breves", "a".repeat(400));
    let op = |params| {
        dispatch(&fixture.0, &fixture.0, params, || Ok(()))
            .ok()
            .unwrap()
    };
    op(json!({
        "action":"set","id":{"kind":"note","slug":"note"},
        "content":{"title":"Proyecto","body":body}
    }));
    let result = op(json!({"action":"search","query":"planeacion"}));
    let excerpt = result["items"][0]["snippet"].as_str().unwrap();
    assert!(excerpt.starts_with('…'));
    assert!(excerpt.contains("planeación"));
    assert!(excerpt.chars().count() <= 240);
    assert!(!excerpt.chars().any(char::is_control));
}
