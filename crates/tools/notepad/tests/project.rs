#![cfg(target_os = "linux")]

use harmony_core::Error;
use harmony_notepad::{Access, Draft, NoteId, Notepad, Origin};
use harmony_storage::{Key, ProjectKnowledge, SearchQuery};
use serde_json::json;
use std::{cell::Cell, fs, path::PathBuf, sync::Barrier};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "harmony-notepad-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos(),
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn project(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir(&path).unwrap();
        path
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn allow(_: Access<'_>) -> Result<(), Error> {
    Ok(())
}
fn id(name: &str) -> NoteId {
    NoteId::parse(name).ok().unwrap()
}
fn note(body: &str) -> Draft {
    Draft {
        title: "Project decision".into(),
        body: body.into(),
    }
}

#[test]
fn reads_do_not_provision_storage_and_writes_require_live_authority() {
    let f = Fixture::new();
    let project = f.project("project");
    let name = id("dependency");
    let clean = Notepad::new(&f.0, &project, Origin::Operator, allow);
    assert!(clean.list(None, 4).ok().unwrap().items.is_empty());
    assert_eq!(clean.show(&name).err().unwrap().code, "notepad_missing");
    assert!(!project.join(".harmony").exists());

    let deny = |_: Access<'_>| Err(Error::new("test_denied", "Test policy"));
    let unauthorized = Notepad::new(&f.0, &project, Origin::Operator, deny);
    assert_eq!(
        unauthorized
            .create(&name, note("Denied"))
            .err()
            .unwrap()
            .code,
        "test_denied"
    );
    assert!(!project.join(".harmony").exists());

    let calls = Cell::new(0);
    let revoked = Notepad::new(&f.0, &project, Origin::Operator, |access: Access<'_>| {
        assert!(matches!(access, Access::Create(_)));
        calls.set(calls.get() + 1);
        if calls.get() < 3 {
            Ok(())
        } else {
            Err(Error::new("test_revoked", "Test policy"))
        }
    });
    assert_eq!(
        revoked.create(&name, note("Revoked")).err().unwrap().code,
        "test_revoked"
    );
    assert_eq!(clean.show(&name).err().unwrap().code, "notepad_missing");

    let prefs = f.0.join(".pi/harmony");
    fs::create_dir_all(&prefs).unwrap();
    fs::write(
        prefs.join("preferences.toml"),
        "version = 1\n[features]\nknowledge = false\n",
    )
    .unwrap();
    assert_eq!(
        clean.list(None, 4).err().unwrap().code,
        "knowledge_disabled"
    );
    assert!(!f.0.join(".pi/harmony/storage").exists());
}

#[test]
fn owners_and_revisions_are_checked_atomically_and_origin_is_immutable() {
    let f = Fixture::new();
    let project = f.project("project");
    let peer = f.project("peer");
    let name = id("handoff");
    let maker = Origin::Secondary("individual".into());
    let owner = Notepad::new(&f.0, &project, maker.clone(), allow);
    let revision = owner.create(&name, note("Original")).ok().unwrap().revision;
    let foreign = Notepad::new(&f.0, &project, Origin::Secondary("other".into()), allow);
    assert_eq!(
        foreign
            .edit(&name, note("No"), &revision)
            .err()
            .unwrap()
            .code,
        "notepad_denied"
    );
    assert_eq!(
        Notepad::new(&f.0, &peer, maker.clone(), allow)
            .show(&name)
            .err()
            .unwrap()
            .code,
        "notepad_missing"
    );

    let gate = Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let run = |text| {
            let host = Notepad::new(&f.0, &project, Origin::Primary("primary".into()), allow);
            gate.wait();
            host.edit(&name, note(text), &revision)
                .map(|_| ())
                .map_err(|error| error.code)
        };
        let first = scope.spawn(move || run("First update"));
        let second = scope.spawn(move || run("Second update"));
        [first.join().unwrap(), second.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results.contains(&Err("notepad_stale")));
    let after = owner.show(&name).ok().unwrap();
    assert_eq!(after.summary.origin, Some(maker));
    assert!(matches!(
        after.body.as_str(),
        "First update" | "Second update"
    ));
    assert!(!peer.join(".harmony").exists());
}

#[test]
fn paging_and_search_hide_archived_notes_and_exclude_other_families() {
    let f = Fixture::new();
    let project = f.project("project");
    let host = Notepad::new(&f.0, &project, Origin::Operator, allow);
    let saved = host.create(&id("alpha"), note("Planeación")).ok().unwrap();
    host.create(&id("gamma"), note("Independent")).ok().unwrap();
    let first = host.list(None, 1).ok().unwrap();
    assert_eq!(first.items[0].id.as_str(), "alpha");
    let second = host.list(first.next_after.as_ref(), 1).ok().unwrap();
    assert_eq!(second.items[0].id.as_str(), "gamma");
    assert!(second.next_after.is_none());

    let db = ProjectKnowledge::open(&project).unwrap();
    let records = db.records();
    records
        .put(
            &Key::parse("plan-unrelated").unwrap(),
            r#"{"content":{"title":"Plan only","body":"Unrelated"},"updated_utc":"2026-12-01"}"#,
            None,
        )
        .unwrap();
    let query = SearchQuery::parse("planeacion").unwrap();
    assert_eq!(db.search(&query).unwrap()[0].key.as_str(), "note-alpha");
    db.archive(&Key::parse("note-alpha").unwrap(), &saved.revision)
        .unwrap();
    assert!(db.search(&query).unwrap().is_empty());
    assert_eq!(
        host.show(&id("alpha")).err().unwrap().code,
        "notepad_missing"
    );
    assert_eq!(
        host.edit(&id("alpha"), note("hidden"), &saved.revision)
            .err()
            .unwrap()
            .code,
        "notepad_stale"
    );
    let visible = host.list(None, 32).ok().unwrap();
    assert_eq!(visible.items.len(), 1);
    assert_eq!(visible.items[0].id.as_str(), "gamma");

    let deny_gamma = Notepad::new(&f.0, &project, Origin::Operator, |access: Access<'_>| {
        if matches!(access, Access::Read(note) if note.as_str() == "gamma") {
            Err(Error::new("test_denied", "Read scope denied"))
        } else {
            Ok(())
        }
    });
    assert_eq!(deny_gamma.list(None, 32).err().unwrap().code, "test_denied");
}

#[test]
fn limits_warn_at_160_without_eviction_and_legacy_origin_is_not_invented() {
    let f = Fixture::new();
    let project = f.project("project");
    let host = Notepad::new(&f.0, &project, Origin::Operator, allow);
    let text = "😀".repeat(1_500);
    let too_large = format!("{text}x");
    assert_eq!(
        host.create(&id("oversized"), note(&too_large))
            .err()
            .unwrap()
            .code,
        "notepad_invalid"
    );
    assert!(!project.join(".harmony").exists());
    host.create(&id("boundary"), note(&text)).ok().unwrap();

    let db = ProjectKnowledge::open(&project).unwrap();
    let records = db.records();
    let legacy = json!({"content":{"title":"Legacy","body":"Earlier note","visibility":"private",
        "state":null,"reference":null},"updated_utc":"2026-12-01"})
    .to_string();
    let legacy_key = Key::parse("note-legacy").unwrap();
    let legacy_revision = records.put(&legacy_key, &legacy, None).unwrap();
    assert!(
        host.show(&id("legacy"))
            .ok()
            .unwrap()
            .summary
            .origin
            .is_none()
    );
    assert_eq!(
        host.edit(&id("legacy"), note("new"), &legacy_revision)
            .err()
            .unwrap()
            .code,
        "notepad_legacy"
    );

    for i in 2..159 {
        records
            .put(
                &Key::parse(&format!("note-seed-{i}")).unwrap(),
                &legacy,
                None,
            )
            .unwrap();
    }
    let warning = host
        .create(&id("warning"), note("160th note"))
        .ok()
        .unwrap();
    assert_eq!(warning.active_notes, 160);
    assert!(warning.near_capacity);
    for i in 160..200 {
        records
            .put(
                &Key::parse(&format!("note-seed-{i}")).unwrap(),
                &legacy,
                None,
            )
            .unwrap();
    }
    assert_eq!(
        host.create(&id("extra"), note("No room"))
            .err()
            .unwrap()
            .code,
        "notepad_limit"
    );
    assert_eq!(
        host.create(&id("boundary"), note("Duplicate"))
            .err()
            .unwrap()
            .code,
        "notepad_stale"
    );
    assert_eq!(host.show(&id("boundary")).ok().unwrap().body, text);
    db.archive(&legacy_key, &legacy_revision).unwrap();
    assert_eq!(
        host.create(&id("extra"), note("Slot freed"))
            .ok()
            .unwrap()
            .active_notes,
        200
    );
}

#[test]
fn batch_pages_keep_only_authorized_notes_in_order_and_recheck_delivery() {
    let f = Fixture::new();
    let project = f.project("project");
    let host = Notepad::new(&f.0, &project, Origin::Operator, allow);
    let ids: Vec<_> = (0..34).map(|n| id(&format!("item-{n:02}"))).collect();
    let revisions: Vec<_> = ids
        .iter()
        .map(|name| host.create(name, note("Fixture")).ok().unwrap().revision)
        .collect();
    let filtered = Notepad::new(&f.0, &project, Origin::Operator, |access: Access<'_>| {
        if matches!(access, Access::Read(note) if note == &ids[1]) {
            return Err(Error::new("knowledge_record_hidden", "Fixture"));
        }
        Ok(())
    });
    let page = filtered.list(None, 32).ok().unwrap();
    assert_eq!(page.items.len(), 32);
    for (item, index) in page.items.iter().zip((0..33).filter(|&n| n != 1)) {
        assert_eq!(item.id, ids[index]);
        assert_eq!(item.revision, revisions[index]);
    }
    assert_eq!(page.next_after.as_ref(), Some(&ids[32]));
    let tail = filtered.list(page.next_after.as_ref(), 32).ok().unwrap();
    assert_eq!(tail.items[0].id, ids[33]);
    assert!(tail.next_after.is_none());
    let seen = Cell::new(false);
    let revoked = Notepad::new(&f.0, &project, Origin::Operator, |access: Access<'_>| {
        if matches!(access, Access::Read(note) if note == &ids[0]) && seen.replace(true) {
            return Err(Error::new("revoked", "Fixture"));
        }
        Ok(())
    });
    assert_eq!(revoked.list(None, 10).err().unwrap().code, "revoked");
}
