#![cfg(target_os = "linux")]

use harmony_memory::serve;
use harmony_storage::{Key, Storage};
use serde_json::{Value, json};
use std::{
    fs,
    io::Cursor,
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
};

struct Home(PathBuf);
impl Home {
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!(
            "harmony-memory-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&home).unwrap();
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir_all(home.join(".pi/harmony")).unwrap();
        Self(home)
    }
    fn request(&self, input: Value) -> Value {
        self.raw(input.to_string().as_bytes())
    }
    fn raw(&self, input: &[u8]) -> Value {
        let mut response = Vec::new();
        serve(&self.0, Cursor::new(input), &mut response).unwrap();
        serde_json::from_slice(&response).unwrap()
    }
}
impl Drop for Home {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn operator_statements_persist_and_topics_are_loaded_separately() {
    let home = Home::new();
    let state = home.0.join(".pi/harmony/storage/state.sqlite3");
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"],
        json!({"base":[],"index":[]})
    );
    assert!(!state.exists());
    for (slot, value) in [
        ("language", "es"),
        ("writing-examples", "several"),
        ("coding-explanation", "step-by-step"),
    ] {
        assert_eq!(
            home.request(json!({"action":"set","slot":slot,"value":value,"expected":null}))["ok"]["unchanged"],
            false
        );
    }
    let base = home.request(json!({"action":"snapshot"}));
    assert_eq!(base["ok"]["base"][0]["value"], "es");
    assert_eq!(base["ok"]["base"][0]["provenance"], "stated");
    assert_eq!(base["ok"]["base"][0]["source"], "pi-operator");
    assert_eq!(base["ok"]["index"][0]["topic"], "writing");
    assert_eq!(
        base["ok"]["index"][0]["updated_utc"]
            .as_str()
            .unwrap()
            .len(),
        10
    );
    assert!(!base.to_string().contains("several"));
    assert!(!base.to_string().contains("step-by-step"));
    let topic = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(topic["ok"]["entries"][0]["value"], "several");
    assert!(!topic.to_string().contains("step-by-step"));
    assert_eq!(
        fs::metadata(&state).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!home.0.join(".pi/harmony/preferences.toml").exists());
    let db = Storage::open(&home.0.join(".pi/harmony")).unwrap();
    assert!(
        db.knowledge(&Key::parse("fixture-project").unwrap())
            .list(None, 10)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn rejects_free_text_extra_fields_and_non_user_provenance_before_writing() {
    let home = Home::new();
    for input in [
        json!({"action":"set","slot":"detail","value":"PRIVATE-FREE-TEXT","expected":null}),
        json!({"action":"set","slot":"religion","value":"brief"}),
        json!({"action":"set","slot":"detail","value":"brief","source":"inferred"}),
        json!({"action":"set","slot":"detail","value":"brief","project":"other"}),
        json!({"action":"topic","topic":"PRIVATE-FREE-TEXT"}),
        json!({"action":"export"}),
    ] {
        let response = home.request(input);
        assert!(response["error"].is_string());
        assert!(!response.to_string().contains("PRIVATE-FREE-TEXT"));
    }
    assert_eq!(home.raw(&[b'x'; 1025])["error"], "invalid_request");
    assert!(!home.0.join(".pi/harmony/storage").exists());
}

#[test]
fn replacement_and_removal_are_versioned_and_do_not_accumulate() {
    let home = Home::new();
    let store = |value, rev| {
        home.request(json!({"action":"set","slot":"writing-format","value":value,"expected":rev}))
    };
    let inspect =
        || home.request(json!({"action":"inspect","slot":"writing-format"}))["ok"]["entry"].clone();
    assert_eq!(store("prose", Value::Null)["ok"]["unchanged"], false);
    let first = inspect();
    assert_eq!(
        store("prose", first["revision"].clone())["ok"]["unchanged"],
        true
    );
    assert_eq!(inspect(), first);
    assert_eq!(
        store("bullets", first["revision"].clone())["ok"]["unchanged"],
        false
    );
    assert_eq!(
        store("prose", first["revision"].clone())["error"],
        "conflict"
    );
    assert_eq!(
        home.request(
            json!({"action":"forget","slot":"writing-format","expected":first["revision"]})
        )["error"],
        "conflict"
    );
    let current = inspect();
    assert_eq!(current["value"], "bullets");
    assert_eq!(
        home.request(
            json!({"action":"forget","slot":"writing-format","expected":current["revision"]})
        )["ok"]["forgotten"],
        true
    );
    assert_eq!(inspect(), Value::Null);
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"],
        json!([])
    );
}

#[test]
fn does_not_follow_operator_app_symlinks_or_expose_unknown_record_contents() {
    let home = Home::new();
    let outside = Home::new();
    let path = home.0.join(".pi/harmony");
    fs::remove_dir(&path).unwrap();
    symlink(outside.0.join(".pi/harmony"), &path).unwrap();
    assert_eq!(
        home.request(json!({"action":"set","slot":"language","value":"en"}))["error"],
        "unavailable"
    );
    assert!(!outside.0.join(".pi/harmony/storage").exists());
    fs::set_permissions(&outside.0, fs::Permissions::from_mode(0o770)).unwrap();
    assert_eq!(
        outside.request(json!({"action":"set","slot":"language","value":"en"}))["error"],
        "unavailable"
    );
    fs::set_permissions(&outside.0, fs::Permissions::from_mode(0o700)).unwrap();
    let db = Storage::open(&outside.0.join(".pi/harmony")).unwrap();
    db.memory()
        .put(
            &Key::parse("language").unwrap(),
            r#"{"value":"PRIVATE-UNKNOWN-RECORD","updated_utc":"2026-12-15"}"#,
            None,
        )
        .unwrap();
    let response = outside.request(json!({"action":"snapshot"}));
    assert_eq!(response["error"], "unavailable");
    assert!(!response.to_string().contains("PRIVATE-UNKNOWN-RECORD"));
}

#[test]
fn capture_preserves_source_and_rolls_back_all_changes_on_a_stale_revision() {
    let home = Home::new();
    let inspect =
        |slot| home.request(json!({"action":"inspect","slot":slot}))["ok"]["entry"].clone();
    assert_eq!(
        home.request(json!({"action":"set","slot":"detail","value":"balanced"}))["ok"]["unchanged"],
        false
    );
    let first = inspect("detail");
    assert_eq!(first["source"], "pi-operator");
    assert_eq!(
        home.request(json!({"action":"capture","preferences":[
            {"slot":"writing-format","value":"bullets","expected":null},
            {"slot":"detail","value":"brief","expected":"a".repeat(32)}
        ]}))["error"],
        "conflict"
    );
    assert_eq!(inspect("writing-format"), Value::Null);
    assert_eq!(inspect("detail"), first);
    assert_eq!(
        home.request(json!({"action":"capture","preferences":[
            {"slot":"writing-format","value":"bullets","expected":null},
            {"slot":"detail","value":"brief","expected":first["revision"]}
        ]}))["ok"]["saved"],
        2
    );
    for slot in ["writing-format", "detail"] {
        let entry = inspect(slot);
        assert_eq!(entry["source"], "pi-conversation");
        assert_eq!(entry["provenance"], "stated");
    }
}

#[test]
fn capture_rejects_unsupported_duplicates_and_source_injection_before_opening_storage() {
    let home = Home::new();
    for preferences in [
        json!([{"slot":"health","value":"SYNTHETIC-UNSUPPORTED","expected":null}]),
        json!([{"slot":"detail","value":"brief","expected":null},{"slot":"detail","value":"detailed","expected":null}]),
        json!([{"slot":"detail","value":"brief","expected":null,"source":"assistant"}]),
        json!([{"slot":"language","value":"SYNTHETIC-UNSUPPORTED","expected":null}]),
        json!([]),
    ] {
        let response = home.request(json!({"action":"capture","preferences":preferences}));
        assert!(response["error"].is_string());
        assert!(!response.to_string().contains("SYNTHETIC-UNSUPPORTED"));
    }
    assert!(!home.0.join(".pi/harmony/storage").exists());
}

#[test]
fn topic_metadata_is_separate_and_corrupt_body_is_not_opened_for_the_index() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"set","slot":"writing-format","value":"prose"}))["ok"]["unchanged"],
        false
    );
    let indexed = home.request(json!({"action":"snapshot"}));
    let document = &indexed["ok"]["index"][0];
    assert_eq!(document["name"], "Writing");
    assert_eq!(document["description"], "Writing format and examples");
    assert_eq!(document["aliases"], json!(["prose", "redaccion"]));
    assert_eq!(document["sources"], json!(["pi-operator"]));
    assert_eq!(document["revision"].as_str().unwrap().len(), 32);
    let opened = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(opened["ok"]["document"], *document);
    assert_eq!(opened["ok"]["entries"][0]["value"], "prose");
    assert!(document["size"].as_u64().unwrap() <= 768);
    assert!(document.get("entries").is_none());
    assert!(document.get("line_revisions").is_none());

    // Simulate an invalid record written by another trusted local subsystem.
    let db = Storage::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let key = Key::parse("writing-format").unwrap();
    let revision = records.get(&key).unwrap().unwrap().revision;
    records
        .put(
            &key,
            r#"{"value":"SYNTHETIC-UNSUPPORTED","updated_utc":"2026-12-15"}"#,
            Some(&revision),
        )
        .unwrap();
    assert_eq!(home.request(json!({"action":"snapshot"})), indexed);
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"}))["error"],
        "unavailable"
    );
    assert_eq!(
        home.request(json!({"action":"compact"}))["error"],
        "unavailable"
    );
    assert_eq!(home.request(json!({"action":"snapshot"})), indexed);
}

#[test]
fn compact_builds_missing_indexes_without_rewriting_facts_and_is_idempotent() {
    let home = Home::new();
    // Pre-index Memory is upgraded on a real update or explicit compaction without altering its facts.
    let db = Storage::open(&home.0.join(".pi/harmony")).unwrap();
    db.memory()
        .put(
            &Key::parse("writing-examples").unwrap(),
            r#"{"value":"one","updated_utc":"2026-12-15","source":"pi-conversation"}"#,
            None,
        )
        .unwrap();
    let before = home.request(json!({"action":"topic","topic":"writing"}));
    assert!(before["ok"]["document"]["revision"].is_null());
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        2
    );
    let after = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(before["ok"]["entries"], after["ok"]["entries"]);
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        0
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"})),
        after
    );

    let original = after["ok"]["entries"][0]["revision"].clone();
    assert_eq!(
        home.request(
            json!({"action":"set","slot":"writing-examples","value":"none","expected":original})
        )["ok"]["unchanged"],
        false
    );
    let replaced = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(replaced["ok"]["entries"].as_array().unwrap().len(), 1);
    assert_eq!(replaced["ok"]["entries"][0]["value"], "none");
    assert_ne!(
        replaced["ok"]["document"]["revision"],
        after["ok"]["document"]["revision"]
    );
    assert_eq!(home.request(json!({"action":"forget","slot":"writing-examples","expected":replaced["ok"]["entries"][0]["revision"]}))["ok"]["forgotten"], true);
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"],
        json!([])
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"}))["ok"],
        json!({"entries":[],"document":null})
    );
}

#[test]
fn forgetting_a_newer_statement_updates_the_topic_day_without_redating_older_facts() {
    let home = Home::new();
    let db = Storage::open(&home.0.join(".pi/harmony")).unwrap();
    db.memory()
        .put(
            &Key::parse("writing-format").unwrap(),
            r#"{"value":"prose","updated_utc":"2025-01-01","source":"pi-conversation"}"#,
            None,
        )
        .unwrap();
    home.request(json!({"action":"set","slot":"writing-examples","value":"one"}));
    let before = home.request(json!({"action":"topic","topic":"writing"}));
    let old = before["ok"]["entries"][0].clone();
    let new = &before["ok"]["entries"][1];
    let day = time::OffsetDateTime::now_utc().date().to_string();
    assert_eq!(
        home.request(
            json!({"action":"forget","slot":"writing-examples","expected":new["revision"]})
        )["ok"]["forgotten"],
        true
    );
    let after = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(after["ok"]["entries"], json!([old]));
    assert_eq!(after["ok"]["document"]["updated_utc"], day);
    assert_ne!(
        after["ok"]["document"]["revision"],
        before["ok"]["document"]["revision"]
    );
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        1
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"})),
        after
    );
}
