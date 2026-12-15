#![cfg(all(target_os = "linux", feature = "sqlite"))]

mod support;
use harmony_storage::{Error, Key, MAX_PAGE_SIZE, MAX_VALUE_BYTES, Storage, StoragePaths};
use std::{
    fs::{self, DirBuilder, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt, symlink},
};
use support::Home;

fn open(home: &Home) -> Storage {
    Storage::open(home.path()).unwrap()
}

#[test]
fn persists_scopes_in_a_private_sqlite_database() {
    let home = Home::new();
    let project_a = Key::parse("project-a").unwrap();
    let project_b = Key::parse("project-b").unwrap();
    let key = Key::parse("profile").unwrap();
    let revision = {
        let db = open(&home);
        db.knowledge(&project_a)
            .put(&key, "project A fixture", None)
            .unwrap();
        db.knowledge(&project_b)
            .put(&key, "project B fixture", None)
            .unwrap();
        db.memory().put(&key, "global fixture", None).unwrap()
    };
    let db = open(&home);
    let memory = db.memory().get(&key).unwrap().unwrap();
    assert_eq!(memory.value, "global fixture");
    assert_eq!(memory.revision, revision);
    assert_eq!(
        db.knowledge(&project_a).get(&key).unwrap().unwrap().value,
        "project A fixture"
    );
    assert_eq!(
        db.knowledge(&project_b).get(&key).unwrap().unwrap().value,
        "project B fixture"
    );
    assert!(
        db.knowledge(&Key::parse("project-c").unwrap())
            .list(None, 10)
            .unwrap()
            .is_empty()
    );
    let path = home.path().join("storage/state.sqlite3");
    let bytes = fs::read(&path).unwrap();
    assert!(bytes.starts_with(b"SQLite format 3\0"));
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
}

#[test]
fn stale_versions_cannot_overwrite_or_delete_even_after_recreation() {
    let home = Home::new();
    let a = open(&home);
    let b = open(&home);
    let key = Key::parse("index").unwrap();
    let original = a.memory().put(&key, "old", None).unwrap();
    assert!(matches!(
        b.memory().put(&key, "duplicate", None),
        Err(Error::Conflict)
    ));
    let current = b.memory().put(&key, "new", Some(&original)).unwrap();
    assert!(matches!(
        a.memory().put(&key, "stale", Some(&original)),
        Err(Error::Conflict)
    ));
    assert!(matches!(
        a.memory().remove(&key, &original),
        Err(Error::Conflict)
    ));
    assert_eq!(a.memory().get(&key).unwrap().unwrap().value, "new");
    b.memory().remove(&key, &current).unwrap();
    assert!(a.memory().get(&key).unwrap().is_none());
    a.memory().put(&key, "recreated", None).unwrap();
    assert!(matches!(
        b.memory().remove(&key, &current),
        Err(Error::Conflict)
    ));
}

#[test]
fn list_is_bounded_ordered_and_does_not_return_document_bodies() {
    let home = Home::new();
    let db = open(&home);
    let scope = db.memory();
    for name in ["c", "a", "d", "b"] {
        scope
            .put(
                &Key::parse(name).unwrap(),
                "a fixture with ' and \n and \0",
                None,
            )
            .unwrap();
    }
    assert_eq!(
        scope.get(&Key::parse("a").unwrap()).unwrap().unwrap().value,
        "a fixture with ' and \n and \0"
    );
    let first = scope.list(None, 2).unwrap();
    let second = scope.list(first.last().map(|item| &item.key), 2).unwrap();
    assert_eq!(
        first
            .iter()
            .chain(&second)
            .map(|item| item.key.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c", "d"]
    );
    assert!(
        scope
            .list(second.last().map(|item| &item.key), 2)
            .unwrap()
            .is_empty()
    );
    assert!(matches!(scope.list(None, 0), Err(Error::Limit)));
    assert!(matches!(
        scope.list(None, MAX_PAGE_SIZE + 1),
        Err(Error::Limit)
    ));
    let key = Key::parse("limit").unwrap();
    scope
        .put(&key, &"é".repeat(MAX_VALUE_BYTES / 2), None)
        .unwrap();
    let revision = scope.get(&key).unwrap().unwrap().revision;
    assert!(matches!(
        scope.put(&key, &"é".repeat(MAX_VALUE_BYTES / 2 + 1), Some(&revision)),
        Err(Error::Limit)
    ));
    assert_eq!(scope.get(&key).unwrap().unwrap().revision, revision);
    for bad in ["", "../index", "project/a", "with spaces", "ñ"] {
        assert!(matches!(Key::parse(bad), Err(Error::InvalidKey)));
    }
}

#[test]
fn refuses_symlinks_non_private_files_and_foreign_content() {
    let home = Home::new();
    let outside = Home::new();
    let root = home.path().join("storage");
    let db = root.join("state.sqlite3");
    let sentinel = outside.path().join("sentinel");
    fs::write(&sentinel, b"leave this untouched").unwrap();
    symlink(outside.path(), &root).unwrap();
    assert!(matches!(
        Storage::open(home.path()),
        Err(Error::UnsafeLocation)
    ));
    fs::remove_file(&root).unwrap();
    DirBuilder::new().mode(0o700).create(&root).unwrap();
    symlink(&sentinel, &db).unwrap();
    assert!(matches!(
        Storage::open(home.path()),
        Err(Error::UnsafeLocation)
    ));
    fs::remove_file(&db).unwrap();
    fs::hard_link(&sentinel, &db).unwrap();
    assert!(matches!(
        Storage::open(home.path()),
        Err(Error::UnsafeLocation)
    ));
    fs::remove_file(&db).unwrap();
    assert_eq!(fs::read(&sentinel).unwrap(), b"leave this untouched");
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&db)
        .unwrap()
        .write_all(b"not a Harmony database")
        .unwrap();
    fs::set_permissions(&db, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(matches!(
        Storage::open(home.path()),
        Err(Error::UnsafeLocation)
    ));
    fs::set_permissions(&db, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(Storage::open(home.path()).is_err());
    assert_eq!(fs::read(&db).unwrap(), b"not a Harmony database");
}

#[test]
fn preference_toml_is_independent_of_sqlite() {
    let home = Home::new();
    let paths = StoragePaths::resolve(home.path()).unwrap();
    assert_eq!(
        paths.preferences_toml(),
        home.path().join("preferences.toml")
    );
    assert_eq!(
        paths.state_database(),
        home.path().join("storage/state.sqlite3")
    );
    assert!(!paths.sqlite_directory().exists());
    let _db = open(&home);
    assert!(!paths.preferences_toml().exists());
    let example = b"# operator-owned preferences
[session]
archive = true
";
    fs::write(paths.preferences_toml(), example).unwrap();
    let db = open(&home);
    db.memory()
        .put(&Key::parse("sample").unwrap(), "example", None)
        .unwrap();
    assert_eq!(fs::read(paths.preferences_toml()).unwrap(), example);
}

#[test]
fn opening_existing_never_initializes_and_read_only_does_not_reserve_a_writer() {
    let home = Home::new();
    let path = home.path();
    assert!(Storage::open_existing(path, true).unwrap().is_none());
    assert!(Storage::open_existing(path, false).unwrap().is_none());
    assert!(!path.join("storage").exists());

    let writer = Storage::open(path).unwrap();
    let key = Key::parse("fixture").unwrap();
    let revision = writer.memory().put(&key, "committed", None).unwrap();
    writer
        .memory()
        .atomic(|| {
            writer.memory().put(&key, "uncommitted", Some(&revision))?;
            let reader = Storage::open_existing(path, true)?.unwrap();
            assert_eq!(reader.memory().get(&key)?.unwrap().value, "committed");
            assert!(
                reader
                    .memory()
                    .put(&Key::parse("no-write")?, "fixture", None)
                    .is_err()
            );
            Ok(())
        })
        .unwrap();
    assert_eq!(
        writer.memory().get(&key).unwrap().unwrap().value,
        "uncommitted"
    );
    assert!(
        writer
            .memory()
            .get(&Key::parse("no-write").unwrap())
            .unwrap()
            .is_none()
    );
}

#[test]
fn bound_writes_publish_the_revision_used_to_build_the_value() {
    let home = Home::new();
    let db = Storage::open(home.path()).unwrap();
    let key = Key::parse("bound").unwrap();
    let records = db.memory();
    let first = records
        .put_bound(&key, None, |revision| Ok(revision.as_str().into()))
        .unwrap();
    assert_eq!(records.get(&key).unwrap().unwrap().value, first.as_str());
    assert!(
        records
            .put_bound(&key, Some(&first), |_| Err(harmony_storage::Error::Limit))
            .is_err()
    );
    assert_eq!(records.get(&key).unwrap().unwrap().revision, first);
    let second = records
        .put_bound(&key, Some(&first), |revision| Ok(revision.as_str().into()))
        .unwrap();
    assert_eq!(records.get(&key).unwrap().unwrap().value, second.as_str());
    assert!(matches!(
        records.put_bound(&key, Some(&first), |revision| Ok(revision.as_str().into())),
        Err(harmony_storage::Error::Conflict)
    ));
}
