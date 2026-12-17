#![cfg(target_os = "linux")]

use harmony_memory::serve;
use harmony_storage::{Key, MemoryStore};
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
    assert!(!home.0.join(".harmony/knowledge.sqlite3").exists());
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
fn excluded_details_cannot_enter_any_memory_write_path() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"set","slot":"writing-format","value":"prose"}))["ok"]["unchanged"],
        false
    );
    home.request(json!({"action":"compact"}));
    let state = home.0.join(".pi/harmony/storage/state.sqlite3");
    let before = fs::read(&state).unwrap();
    let baseline = home.request(json!({"action":"snapshot"}));
    for category in [
        "identity-number",
        "bank-account-number",
        "immigration-status",
        "caste",
        "abuse-history",
        "suicide",
        "self-harm",
        "eating-disorder",
        "criminal-record",
        "minor-status",
        "psychological-inference",
    ] {
        let synthetic = format!("{category}: SYNTHETIC-EXCLUDED");
        let field = json!({"slot":"detail","value":synthetic,"expected":null});
        for input in [
            json!({"action":"set","slot":category,"value":"brief"}),
            json!({"action":"set","slot":"detail","value":synthetic}),
            json!({"action":"capture","preferences":[{"slot":"language","value":"es"},field]}),
            json!({"action":"save_draft","preferences":[{"slot":"language","value":"es"},field]}),
        ] {
            let result = home.request(input);
            assert!(result["error"].is_string(), "{category}");
            assert!(!result.to_string().contains("SYNTHETIC-EXCLUDED"));
        }
    }
    assert_eq!(fs::read(&state).unwrap(), before);
    assert_eq!(home.request(json!({"action":"snapshot"})), baseline);
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        0
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"}))["ok"]["entries"][0]["value"],
        "prose"
    );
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
    let db = MemoryStore::open(&outside.0.join(".pi/harmony")).unwrap();
    db.memory()
        .put(
            &Key::parse("language").unwrap(),
            r#"{"value":"PRIVATE-UNKNOWN-RECORD","updated_utc":"2026-12-15"}"#,
            None,
        )
        .unwrap();
    let response = outside.request(json!({"action":"snapshot"}));
    assert_eq!(
        response["ok"],
        json!({"base":[],"index":[],"degraded":true})
    );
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
    assert_eq!(document["path"], "memory/writing");
    assert!(document.get("created_utc").is_none());
    assert_eq!(document["description"], "Writing format and examples");
    assert_eq!(document["aliases"], json!(["prose", "redaccion"]));
    assert_eq!(document["sources"], json!(["pi-operator"]));
    assert_eq!(document["revision"].as_str().unwrap().len(), 32);
    let opened = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(opened["ok"]["document"], *document);
    assert_eq!(opened["ok"]["entries"][0]["value"], "prose");
    assert!(document["size"].as_u64().unwrap() <= 768);
    assert_eq!(
        document["size"].as_u64().unwrap() as usize,
        opened["ok"]["entries"].to_string().len()
    );
    assert!(document.get("entries").is_none());
    assert!(document.get("line_revisions").is_none());

    // Simulate an invalid record written by another trusted local subsystem.
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let key = Key::parse("sealed-writing-format").unwrap();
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
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    db.memory()
        .put(
            &Key::parse("writing-examples").unwrap(),
            r#"{"value":"one","updated_utc":"2026-12-15","source":"pi-conversation"}"#,
            None,
        )
        .unwrap();
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"],
        json!([])
    );
    let before = home.request(json!({"action":"topic","topic":"writing"}));
    assert!(before["ok"]["document"]["revision"].is_null());
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        1
    );
    let after = home.request(json!({"action":"topic","topic":"writing"}));
    assert_eq!(before["ok"]["entries"], after["ok"]["entries"]);
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"],
        json!([after["ok"]["document"]])
    );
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
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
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
        0
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"})),
        after
    );
}

#[test]
fn workflow_index_is_bounded_and_keeps_preferences_separate_from_other_topics() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"set","slot":"review-order","value":"file-by-file"}))["ok"]["unchanged"],
        false
    );
    assert_eq!(
        home.request(json!({"action":"capture","preferences":[
            {"slot":"test-scope","value":"targeted-tests","expected":null},
            {"slot":"reference-order","value":"local-first","expected":null}
        ]}))["ok"]["saved"],
        2
    );
    let document = home.request(json!({"action":"topic","topic":"workflow"}));
    let public = &document["ok"]["document"];
    let body = document["ok"]["entries"].as_array().unwrap();
    assert_eq!(body.len(), 3);
    assert_eq!(body[0]["value"], "targeted-tests");
    assert_eq!(body[1]["value"], "file-by-file");
    assert_eq!(body[2]["value"], "local-first");
    assert_eq!(public["sources"], json!(["pi-operator", "pi-conversation"]));
    assert!(public["size"].as_u64().unwrap() <= 768);
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"],
        json!([public])
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"coding"}))["ok"]["entries"],
        json!([])
    );
    assert_eq!(
        home.request(json!({"action":"set","slot":"test-scope","value":"never-test"}))["error"],
        "unsupported_preference"
    );
    assert_eq!(
        home.request(json!({"action":"set","slot":"review-order","value":"hide-risks"}))["error"],
        "unsupported_preference"
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"workflow"})),
        document
    );
}

#[test]
fn the_full_reviewed_catalogue_fits_the_wire_budget_with_revision_tokens() {
    let home = Home::new();
    let mut changes = Vec::new();
    for (slot, before, after) in [
        ("language", "es", "ja"),
        ("detail", "balanced", "detailed"),
        ("writing-format", "prose", "bullets"),
        ("writing-examples", "one", "several"),
        ("coding-explanation", "summary", "step-by-step"),
        ("test-scope", "full-suite", "targeted-tests"),
        ("review-order", "file-by-file", "blocking-first"),
        ("reference-order", "local-first", "official-first"),
    ] {
        assert_eq!(
            home.request(json!({"action":"set","slot":slot,"value":before}))["ok"]["unchanged"],
            false
        );
        let entry = home.request(json!({"action":"inspect","slot":slot}));
        changes
            .push(json!({"slot":slot,"value":after,"expected":entry["ok"]["entry"]["revision"]}));
    }
    let result = home.request(json!({"action":"capture","preferences":changes}));
    assert_eq!(result["ok"]["saved"], 8);
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
}

#[test]
fn draft_preserves_a_distinct_source_and_accepts_only_reviewed_typed_fields() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"save_draft","text":"SYNTHETIC-PRIVATE","preferences":[] }))["error"],
        "invalid_request"
    );
    assert!(!home.0.join(".pi/harmony/storage").exists());
    assert_eq!(
        home.request(json!({"action":"save_draft","preferences":[
            {"slot":"test-scope","value":"targeted-tests","expected":null},
            {"slot":"review-order","value":"file-by-file","expected":null}
        ]}))["ok"]["saved"],
        2
    );
    assert_eq!(
        home.request(json!({"action":"capture","preferences":[
            {"slot":"reference-order","value":"local-first","expected":null}
        ]}))["ok"]["saved"],
        1
    );
    let info = home.request(json!({"action":"topic","topic":"workflow"}));
    assert_eq!(info["ok"]["entries"][0]["source"], "pi-draft");
    assert_eq!(info["ok"]["entries"][0]["provenance"], "stated");
    assert_eq!(
        info["ok"]["document"]["sources"],
        json!(["pi-conversation", "pi-draft"])
    );
    let revision = info["ok"]["entries"][1]["revision"].clone();
    assert_eq!(home.request(json!({"action":"set","slot":"review-order","value":"blocking-first","expected":revision}))["ok"]["unchanged"], false);
    let info = home.request(json!({"action":"topic","topic":"workflow"}));
    assert_eq!(
        info["ok"]["document"]["sources"],
        json!(["pi-operator", "pi-conversation", "pi-draft"])
    );
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["index"][0],
        info["ok"]["document"]
    );
}

#[test]
fn only_verified_current_records_are_returned_and_seals_stay_internal() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"set","slot":"test-scope","value":"targeted-tests"}))["ok"]["unchanged"],
        false
    );
    let current = home.request(json!({"action":"topic","topic":"workflow"}));
    let line = &current["ok"]["entries"][0];
    assert_eq!(line["provenance"], "stated");
    assert!(line.get("seal").is_none());
    assert!(current["ok"]["document"].get("seal").is_none());

    // A storage fixture with a stale/corrupted revision must fail integrity validation.
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let key = Key::parse("sealed-test-scope").unwrap();
    let previous = records.get(&key).unwrap().unwrap();
    let new_revision = records
        .put(&key, &previous.value, Some(&previous.revision))
        .unwrap();
    assert_ne!(new_revision.as_str(), previous.revision.as_str());
    assert_eq!(
        home.request(json!({"action":"inspect","slot":"test-scope"}))["error"],
        "unavailable"
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"workflow"}))["error"],
        "unavailable"
    );
    assert_eq!(
        home.request(json!({"action":"compact"}))["error"],
        "unavailable"
    );
}

#[test]
fn unlabelled_and_inferred_legacy_rows_are_not_promoted() {
    let home = Home::new();
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let key = Key::parse("language").unwrap();
    let old = records
        .put(&key, r#"{"value":"en","updated_utc":"2025-01-01"}"#, None)
        .unwrap();
    assert_eq!(
        home.request(json!({"action":"inspect","slot":"language"}))["error"],
        "unavailable"
    );
    let inferred = records
        .put(
            &key,
            r#"{"value":"en","updated_utc":"2025-01-01","source":"inferred"}"#,
            Some(&old),
        )
        .unwrap();
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"],
        json!({"base":[],"index":[],"degraded":true})
    );
    assert_eq!(
        records.get(&key).unwrap().unwrap().revision.as_str(),
        inferred.as_str()
    );
    assert!(
        records
            .get(&Key::parse("sealed-language").unwrap())
            .unwrap()
            .is_none()
    );
}

#[test]
fn reviewed_changes_seal_labelled_legacy_values_without_duplicating_them() {
    let home = Home::new();
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let old_key = Key::parse("detail").unwrap();
    let old = records
        .put(
            &old_key,
            r#"{"value":"brief","updated_utc":"2025-01-01","source":"pi-conversation"}"#,
            None,
        )
        .unwrap();
    let inspect =
        || home.request(json!({"action":"inspect","slot":"detail"}))["ok"]["entry"].clone();
    let before = inspect();
    assert_eq!(before["source"], "pi-conversation");
    assert_eq!(
        home.request(
            json!({"action":"set","slot":"detail","value":"brief","expected":old.as_str()})
        )["ok"]["unchanged"],
        true
    );
    assert_eq!(inspect(), before);
    assert_eq!(
        home.request(
            json!({"action":"set","slot":"detail","value":"balanced","expected":old.as_str()})
        )["ok"]["unchanged"],
        false
    );
    let after = inspect();
    assert_eq!(after["value"], "balanced");
    assert_eq!(after["source"], "pi-operator");
    assert!(records.get(&old_key).unwrap().is_none());
    let sealed = records
        .get(&Key::parse("sealed-detail").unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(after["revision"], sealed.revision.as_str());
    assert!(
        serde_json::from_str::<Value>(&sealed.value).unwrap()["seal"]
            .as_str()
            .is_some_and(|seal| seal.len() == 64)
    );
    assert_eq!(
        home.request(json!({"action":"forget","slot":"detail","expected":after["revision"]}))["ok"]
            ["forgotten"],
        true
    );
    assert_eq!(inspect(), Value::Null);
}

#[test]
fn operator_can_remove_invalid_rows_without_disclosing_values_or_overwriting_a_concurrent_edit() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"set","slot":"language","value":"en"}))["ok"]["unchanged"],
        false
    );
    assert_eq!(
        home.request(json!({"action":"set","slot":"detail","value":"brief"}))["ok"]["unchanged"],
        false
    );
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let key = Key::parse("sealed-language").unwrap();
    let healthy = records.get(&key).unwrap().unwrap();
    assert_eq!(
        home.request(json!({"action":"inspect_damaged","slot":"language"}))["ok"]["revisions"],
        json!([])
    );
    assert_eq!(home.request(json!({"action":"forget_damaged","slot":"language","expected":[healthy.revision.as_str()]}))["error"], "conflict");

    let damaged = records
        .put(
            &key,
            "synthetic unrecoverable content",
            Some(&healthy.revision),
        )
        .unwrap();
    let review = home.request(json!({"action":"inspect_damaged","slot":"language"}));
    let token = review["ok"]["revisions"][0].as_str().unwrap();
    assert_ne!(token, damaged.as_str());
    assert_eq!(review, json!({"ok":{"revisions":[token]}}));
    records
        .put(&key, "different invalid content", Some(&damaged))
        .unwrap();
    assert_eq!(
        home.request(json!({"action":"forget_damaged","slot":"language","expected":[token]}))["error"],
        "conflict"
    );
    let latest = home.request(json!({"action":"inspect_damaged","slot":"language"}));
    assert_eq!(
        home.request(
            json!({"action":"forget_damaged","slot":"language","expected":latest["ok"]["revisions"]})
        )["ok"]["forgotten"],
        true
    );
    assert_eq!(
        home.request(json!({"action":"inspect","slot":"language"}))["ok"]["entry"],
        Value::Null
    );
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["base"][0]["value"],
        "brief"
    );
}

#[test]
fn compaction_removes_legacy_empty_markers_without_changing_current_statements() {
    let home = Home::new();
    assert_eq!(
        home.request(json!({"action":"set","slot":"test-scope","value":"targeted-tests"}))["ok"]["unchanged"],
        false
    );
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let empty = Key::parse("index-writing").unwrap();
    records.put(&empty, "null", None).unwrap();
    let document = home.request(json!({"action":"topic","topic":"workflow"}));
    let index = home.request(json!({"action":"snapshot"}));
    assert_eq!(index["ok"]["index"][0]["path"], "memory/workflow");
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        1
    );
    assert!(records.get(&empty).unwrap().is_none());
    assert_eq!(
        home.request(json!({"action":"topic","topic":"workflow"})),
        document
    );
    assert_eq!(home.request(json!({"action":"snapshot"})), index);
    assert_eq!(
        home.request(json!({"action":"compact"}))["ok"]["updated"],
        0
    );
}

#[test]
fn a_damaged_slot_and_index_do_not_hide_other_verified_memory() {
    let home = Home::new();
    for (slot, value) in [
        ("language", "es"),
        ("detail", "brief"),
        ("writing-format", "prose"),
        ("test-scope", "targeted-tests"),
    ] {
        assert_eq!(
            home.request(json!({"action":"set","slot":slot,"value":value}))["ok"]["unchanged"],
            false
        );
    }
    let previous = home.request(json!({"action":"snapshot"}));
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    for name in ["sealed-language", "index-writing"] {
        let key = Key::parse(name).unwrap();
        let revision = records.get(&key).unwrap().unwrap().revision;
        records
            .put(&key, "SYNTHETIC-DAMAGED", Some(&revision))
            .unwrap();
    }
    let snapshot = home.request(json!({"action":"snapshot"}));
    assert_eq!(
        snapshot["ok"],
        json!({
            "base": [previous["ok"]["base"][1]],
            "index": [previous["ok"]["index"][1]],
            "degraded": true
        })
    );
    assert!(!snapshot.to_string().contains("SYNTHETIC-DAMAGED"));
    assert_eq!(
        home.request(json!({"action":"topic","topic":"writing"}))["error"],
        "unavailable"
    );
    assert_eq!(
        home.request(json!({"action":"topic","topic":"workflow"}))["ok"]["entries"][0]["value"],
        "targeted-tests"
    );
}

#[test]
fn disabling_memory_blocks_reads_and_writes_without_erasing_stored_data() {
    let home = Home::new();
    let prefs = home.0.join(".pi/harmony/preferences.toml");
    let state = home.0.join(".pi/harmony/storage/state.sqlite3");
    fs::write(&prefs, "version = 1\n[features]\nmemory = false\n").unwrap();
    let set = json!({"action":"set","slot":"language","value":"es"});
    assert_eq!(home.request(set.clone())["error"], "disabled");
    assert!(!state.exists());
    fs::write(&prefs, "version = 1\n[features]\nknowledge = false\n").unwrap();
    assert_eq!(home.request(set)["ok"]["unchanged"], false);
    let before = fs::read(&state).unwrap();
    fs::write(&prefs, "version = 1\n[features]\nmemory = false\n").unwrap();
    for action in [
        json!({"action":"snapshot"}),
        json!({"action":"compact"}),
        json!({"action":"forget","slot":"language","expected":"0".repeat(32)}),
    ] {
        assert_eq!(home.request(action)["error"], "disabled");
    }
    assert_eq!(fs::read(&state).unwrap(), before);
    fs::write(&prefs, "version = 1").unwrap();
    assert_eq!(
        home.request(json!({"action":"snapshot"}))["ok"]["base"][0]["value"],
        "es"
    );
}

#[test]
fn full_text_search_projects_only_current_verified_memory_in_scope() {
    let home = Home::new();
    let q = |query, topics| home.request(json!({"action":"search","query":query,"topics":topics}));
    assert_eq!(q("redaccion", None)["ok"]["items"], json!([]));
    home.request(
        json!({"action":"set","slot":"writing-examples","value":"several","expected":null}),
    );
    home.request(json!({"action":"set","slot":"language","value":"es","expected":null}));
    let path = home.0.join(".pi/harmony");
    MemoryStore::open(&path)
        .unwrap()
        .memory()
        .put(
            &Key::parse("secret-result").unwrap(),
            "INVALID_SENTINEL",
            None,
        )
        .unwrap();
    let file = path.join("storage/state.sqlite3");
    let before = fs::read(&file).unwrap();
    let hit = &q("redacción \"exam*\"", Some(vec!["writing"]))["ok"]["items"][0];
    assert_eq!(hit["id"], "writing");
    assert!(hit["snippet"].as_str().unwrap().contains("several"));
    assert_eq!(q("several", Some(vec!["coding"]))["ok"]["items"], json!([]));
    assert_eq!(q("INVALID_SENTINEL", None)["ok"]["items"], json!([]));
    assert_eq!(
        q("language", Some(vec!["writing"]))["ok"]["items"],
        json!([])
    );
    assert_eq!(q("language", None)["ok"]["items"][0]["id"], "language");
    assert_eq!(q("***", None)["error"], "invalid_search");
    assert_eq!(fs::read(&file).unwrap(), before);
    let rev = home.request(json!({"action":"inspect","slot":"writing-examples"}));
    home.request(json!({"action":"forget","slot":"writing-examples","expected":rev["ok"]["entry"]["revision"]}));
    assert_eq!(q("several", None)["ok"]["items"], json!([]));
}

#[test]
fn search_keeps_verified_hits_when_other_records_are_damaged() {
    let home = Home::new();
    for (slot, value) in [
        ("language", "es"),
        ("writing-examples", "several"),
        ("reference-order", "local-first"),
    ] {
        assert_eq!(
            home.request(json!({"action":"set","slot":slot,"value":value,"expected":null}))["ok"]["unchanged"],
            false
        );
    }
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    for name in ["sealed-language", "sealed-reference-order"] {
        let key = Key::parse(name).unwrap();
        let revision = records.get(&key).unwrap().unwrap().revision;
        records
            .put(&key, "DAMAGED-FIXTURE", Some(&revision))
            .unwrap();
    }
    let response = home.request(json!({"action":"search","query":"redacción"}));
    assert_eq!(response["ok"]["degraded"], true);
    assert_eq!(response["ok"]["items"][0]["id"], "writing");
    assert!(!response.to_string().contains("DAMAGED-FIXTURE"));
    let scoped = home.request(json!({"action":"search","query":"redacción","topics":["writing"]}));
    assert_eq!(scoped["ok"]["items"], response["ok"]["items"]);
    assert!(scoped["ok"].get("degraded").is_none());
}

#[test]
fn proposed_project_fields_and_document_imports_cannot_enter_closed_admission() {
    let home = Home::new();
    let storage = home.0.join(".pi/harmony/storage");
    let marker = "PRIVATE-DOCUMENT-FIXTURE";
    let valid = json!({"slot":"detail","value":"brief","expected":null});
    let rejected = [
        json!({"action":"set","slot":"detail","value":"brief","project": marker}),
        json!({"action":"save_draft","preferences":[valid, {
            "slot":"language","value":"es","expected":null,"scope":{"project":marker}
        }]}),
        json!({"action":"capture","preferences":[valid],"summary": marker}),
        json!({"action":"save_document","body":marker}),
        json!({"action":"import_transcript","content":marker}),
    ];
    for input in &rejected {
        let response = home.request(input.clone());
        assert_eq!(response, json!({"error":"invalid_request"}));
        assert!(
            !storage.exists(),
            "schema rejection must not initialize storage"
        );
    }
    assert_eq!(
        home.request(json!({"action":"set","slot":"writing-format","value":"prose"}))["ok"]["unchanged"],
        false
    );
    let state = storage.join("state.sqlite3");
    let before = fs::read(&state).unwrap();
    let snapshot = home.request(json!({"action":"snapshot"}));
    for input in rejected {
        assert_eq!(home.request(input), json!({"error":"invalid_request"}));
    }
    assert_eq!(fs::read(&state).unwrap(), before);
    assert_eq!(home.request(json!({"action":"snapshot"})), snapshot);
    assert_eq!(
        home.request(json!({"action":"inspect","slot":"detail"}))["ok"]["entry"],
        Value::Null
    );
}

#[test]
fn project_summary_and_preferences_reject_document_content_without_persisting_it() {
    use harmony_memory::serve_project;

    let home = Home::new();
    let project = "a".repeat(64);
    let directory = home.0.join(".pi/harmony/storage");
    let file = directory.join("project-memory.sqlite3");
    let marker = "PRIVATE-PROJECT-PROSE-FIXTURE";
    let call = |body: Value| -> Value {
        let mut response = Vec::new();
        serve_project(
            &home.0,
            &project,
            || true,
            Cursor::new(body.to_string()),
            &mut response,
        )
        .unwrap();
        serde_json::from_slice(&response).unwrap()
    };
    let inputs = [
        (
            json!({"action":"save_document","title":marker,"body":marker}),
            "invalid_request",
        ),
        (
            json!({"action":"import_transcript","content":marker}),
            "invalid_request",
        ),
        (json!({"action":"summary","body":marker}), "invalid_request"),
        (
            json!({"action":"summary","title":marker}),
            "invalid_request",
        ),
        (
            json!({"action":"summary","project":marker}),
            "invalid_request",
        ),
        (
            json!({"action":"set","slot":"review-order","value":"file-by-file","expected":null,"label":marker}),
            "invalid_request",
        ),
        (
            json!({"action":"set","slot":"review-order","value":marker,"expected":null}),
            "unsupported_preference",
        ),
    ];
    for (request, reason) in &inputs {
        assert_eq!(call(request.clone()), json!({"error":reason}));
        assert!(
            !directory.exists(),
            "rejected text must not initialize storage"
        );
    }

    assert_eq!(
        call(json!({"action":"set","slot":"review-order","value":"file-by-file","expected":null})),
        json!({"ok":{"saved":true}})
    );
    let before = fs::read(&file).unwrap();
    let listing = || {
        fs::read_dir(&directory)
            .unwrap()
            .map(|file| file.unwrap().file_name())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let files = listing();
    let view = call(json!({"action":"summary"}));
    assert_eq!(view["ok"]["entries"][0]["value"], "file-by-file");
    for (request, reason) in inputs {
        assert_eq!(call(request), json!({"error":reason}));
    }
    assert_eq!(call(json!({"action":"summary"})), view);
    assert_eq!(fs::read(&file).unwrap(), before);
    assert_eq!(listing(), files, "rejection must not leave a sidecar");
}

#[test]
fn project_override_is_private_revision_bound_and_falls_back_only_on_absence() {
    use harmony_memory::serve_project;
    use std::cell::Cell;

    let home = Home::new();
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    let call = |scope: &str, body: Value, verify: &dyn Fn() -> bool| -> Value {
        let mut response = Vec::new();
        serve_project(
            &home.0,
            scope,
            verify,
            Cursor::new(body.to_string()),
            &mut response,
        )
        .unwrap();
        serde_json::from_slice(&response).unwrap()
    };
    let inspect = |scope: &str| call(scope, json!({"action":"inspect"}), &|| true);
    let set = |scope: &str, value: &str, expected: Value| {
        call(
            scope,
            json!({"action":"set","value":value,"expected":expected}),
            &|| true,
        )
    };
    let state = home.0.join(".pi/harmony/storage/project-memory.sqlite3");
    let summary = |scope: &str| call(scope, json!({"action":"summary"}), &|| true);
    assert_eq!(summary(&a)["ok"], json!({"entries":[]}));
    assert_eq!(summary("invalid")["error"], "project_unavailable");
    assert_eq!(
        call(
            &a,
            json!({"action":"summary","body":"never accepted"}),
            &|| true
        )["error"],
        "invalid_request"
    );

    assert_eq!(
        inspect(&a)["ok"],
        json!({"override":null,"global_default":null})
    );
    assert!(!state.exists());
    assert_eq!(
        call(
            &a,
            json!({"action":"set","value":"full-suite","expected":null}),
            &|| false
        )["error"],
        "project_unavailable"
    );
    assert_eq!(
        call(
            &a,
            json!({"action":"set","value":"full-suite","project":b}),
            &|| true
        )["error"],
        "invalid_request"
    );
    assert_eq!(
        call(&a, json!({"action":"set","value":"full-suite"}), &|| true)["error"],
        "invalid_request",
        "only an explicit null represents the reviewed absence of an override"
    );
    assert_eq!(inspect("invalid")["error"], "project_unavailable");
    assert_eq!(
        set(&a, "free text", Value::Null)["error"],
        "unsupported_preference"
    );
    assert!(!state.exists());

    assert_eq!(
        home.request(json!({"action":"set","slot":"test-scope","value":"targeted-tests"}))["ok"]["unchanged"],
        false
    );
    let baseline = home.request(json!({"action":"topic","topic":"workflow"}));
    assert_eq!(set(&a, "full-suite", Value::Null)["ok"]["saved"], true);
    let initial = inspect(&a);
    let revision = initial["ok"]["override"]["revision"].clone();
    let review_order = |scope: &str| {
        call(
            scope,
            json!({"action":"inspect","slot":"review-order"}),
            &|| true,
        )
    };
    assert_eq!(review_order(&a)["ok"]["override"], Value::Null);
    assert_eq!(
        call(
            &a,
            json!({"action":"set","slot":"review-order","value":"full-suite","expected":null}),
            &|| true
        )["error"],
        "unsupported_preference"
    );
    assert_eq!(
        call(
            &a,
            json!({"action":"set","slot":"language","value":"es","expected":null}),
            &|| true
        )["error"],
        "invalid_request"
    );
    assert_eq!(
        call(
            &a,
            json!({"action":"set","slot":"review-order","value":"file-by-file","expected":null}),
            &|| true
        )["ok"]["saved"],
        true
    );
    assert_eq!(review_order(&a)["ok"]["override"]["value"], "file-by-file");
    assert_eq!(review_order(&b)["ok"]["override"], Value::Null);
    assert_eq!(
        call(
            &a,
            json!({"action":"forget","slot":"review-order","expected":revision}),
            &|| true
        )["error"],
        "conflict"
    );
    let review_revision = review_order(&a)["ok"]["override"]["revision"].clone();
    let reference_order = |scope: &str| {
        call(
            scope,
            json!({"action":"inspect","slot":"reference-order"}),
            &|| true,
        )
    };
    assert_eq!(reference_order(&a)["ok"]["override"], Value::Null);
    assert_eq!(
        call(
            &a,
            json!({"action":"set","slot":"reference-order","value":"blocking-first","expected":null}),
            &|| true
        )["error"],
        "unsupported_preference"
    );
    assert_eq!(
        call(
            &a,
            json!({"action":"set","slot":"reference-order","value":"official-first","expected":null}),
            &|| true
        )["ok"]["saved"],
        true
    );
    let ref_state = reference_order(&a);
    assert_eq!(ref_state["ok"]["override"]["value"], "official-first");
    assert_eq!(reference_order(&b)["ok"]["override"], Value::Null);
    let ref_revision = &ref_state["ok"]["override"]["revision"];
    assert_eq!(
        call(
            &a,
            json!({"action":"verify","checks":[
                {"slot":"reference-order","revision":ref_revision},
                {"slot":"reference-order","revision":ref_revision},
            ]}),
            &|| true
        )["error"],
        "unsupported_preference"
    );
    let verify_all = || {
        call(
            &a,
            json!({"action":"verify","checks":[
                {"slot":"test-scope","revision":revision},
                {"slot":"review-order","revision":review_revision},
                {"slot":"reference-order","revision":ref_revision},
            ]}),
            &|| true,
        )
    };
    assert_eq!(verify_all()["ok"]["verified"], true);
    let snapshot = summary(&a);
    let entries = snapshot["ok"]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(
        entries
            .iter()
            .map(|row| row["slot"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["test-scope", "review-order", "reference-order"]
    );
    assert_eq!(entries[2]["value"], "official-first");
    assert!(
        entries
            .iter()
            .all(|row| row.as_object().unwrap().len() == 3)
    );
    assert_eq!(summary(&b)["ok"], json!({"entries":[]}));

    assert_eq!(
        call(
            &a,
            json!({"action":"forget","slot":"review-order","expected":review_revision}),
            &|| true
        )["ok"]["forgotten"],
        true
    );
    assert_eq!(verify_all()["error"], "conflict");
    assert_eq!(summary(&a)["ok"]["entries"].as_array().unwrap().len(), 2);
    assert_eq!(inspect(&a), initial);
    assert_eq!(initial["ok"]["override"]["value"], "full-suite");
    assert_eq!(
        inspect(&b)["ok"],
        json!({"override":null,"global_default":"targeted-tests"})
    );
    assert_eq!(
        set(&b, "targeted-tests", revision.clone())["error"],
        "conflict"
    );
    assert_eq!(set(&b, "targeted-tests", Value::Null)["ok"]["saved"], true);
    assert_eq!(inspect(&a), initial);

    let checks = Cell::new(0);
    let revoked = || {
        checks.set(checks.get() + 1);
        checks.get() < 4
    };
    assert_eq!(
        call(
            &a,
            json!({"action":"set","value":"targeted-tests","expected":revision}),
            &revoked
        )["error"],
        "unavailable"
    );
    assert_eq!(checks.get(), 4);
    assert_eq!(
        inspect(&a),
        initial,
        "authority loss inside the transaction rolls back"
    );
    let prefs = home.0.join(".pi/harmony/preferences.toml");
    let checks = Cell::new(0);
    let disable_before_commit = || {
        checks.set(checks.get() + 1);
        if checks.get() == 4 {
            fs::write(&prefs, "version = 1\n[features]\nmemory = false\n").unwrap();
        }
        true
    };
    assert_eq!(
        call(
            &a,
            json!({"action":"forget","expected":revision}),
            &disable_before_commit
        )["error"],
        "unavailable"
    );
    assert_eq!(checks.get(), 4);
    assert_eq!(inspect(&a)["error"], "disabled");
    assert_eq!(summary(&a)["error"], "disabled");
    fs::remove_file(prefs).unwrap();
    assert_eq!(
        inspect(&a),
        initial,
        "disabling during a write must preserve the previous value"
    );

    // Copy a real row into a different project to model storage corruption.
    // An invalid override never silently falls back to the global value.
    let wrong = "c".repeat(64);
    let store =
        harmony_storage::ProjectMemoryStore::open(&home.0.join(".pi/harmony"), false, false)
            .unwrap()
            .unwrap();
    let key = Key::parse("sealed-test-scope").unwrap();
    let original = store.preferences(&a).unwrap().get(&key).unwrap().unwrap();
    store
        .preferences(&wrong)
        .unwrap()
        .put(&key, &original.value, None)
        .unwrap();
    assert_eq!(inspect(&wrong)["error"], "unavailable");
    assert_eq!(summary(&wrong), json!({"error":"unavailable"}));
    let review = call(
        &wrong,
        json!({"action":"inspect_damaged","slot":"test-scope"}),
        &|| true,
    );
    let tokens = &review["ok"]["revisions"];
    assert_eq!(tokens.as_array().unwrap().len(), 1);
    assert_eq!(review, json!({"ok":{"revisions":tokens}}));
    let remove = json!({"action":"forget_damaged","slot":"test-scope","expected":tokens});
    assert_eq!(call(&a, remove.clone(), &|| true)["error"], "conflict");
    assert_eq!(
        call(&wrong, remove.clone(), &|| false)["error"],
        "project_unavailable"
    );
    assert_eq!(call(&wrong, remove, &|| true)["ok"]["forgotten"], true);
    assert_eq!(inspect(&wrong)["ok"]["override"], Value::Null);
    drop(store);
    assert_eq!(
        call(&a, json!({"action":"forget","expected":revision}), &|| true)["ok"]["forgotten"],
        true
    );
    assert_eq!(
        inspect(&a)["ok"],
        json!({"override":null,"global_default":"targeted-tests"})
    );
    assert_eq!(inspect(&b)["ok"]["override"]["value"], "targeted-tests");
    assert_eq!(
        home.request(json!({"action":"topic","topic":"workflow"})),
        baseline
    );
    assert_eq!(
        fs::metadata(state).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn capture_review_reads_only_requested_slots_in_one_snapshot() {
    let home = Home::new();
    let request = json!({"action":"inspect_many","slots":["detail","language"]});
    assert_eq!(home.request(request.clone()), json!({"ok":{"entries":[]}}));
    for (slot, value) in [
        ("language", "es"),
        ("test-scope", "full-suite"),
        ("detail", "brief"),
    ] {
        assert_eq!(
            home.request(json!({"action":"set","slot":slot,"value":value}))["ok"]["unchanged"],
            false
        );
    }
    let result = home.request(request);
    let rows = result["ok"]["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for (row, slot) in rows.iter().zip(["detail", "language"]) {
        assert_eq!(
            row,
            &home.request(json!({"action":"inspect","slot":slot}))["ok"]["entry"]
        );
    }
    for slots in [json!([]), json!(["detail", "detail"]), json!(["unknown"])] {
        assert!(home.request(json!({"action":"inspect_many","slots":slots}))["error"].is_string());
    }
}

#[test]
fn recovering_one_of_two_invalid_slots_withholds_the_index_and_keeps_good_facts() {
    let home = Home::new();
    for (slot, value) in [
        ("test-scope", "full-suite"),
        ("review-order", "blocking-first"),
        ("reference-order", "local-first"),
        ("writing-format", "bullets"),
    ] {
        assert_eq!(
            home.request(json!({"action":"set","slot":slot,"value":value}))["ok"]["unchanged"],
            false
        );
    }
    let db = MemoryStore::open(&home.0.join(".pi/harmony")).unwrap();
    let records = db.memory();
    let good = home.request(json!({"action":"inspect","slot":"reference-order"}));
    let writing = home.request(json!({"action":"topic","topic":"writing"}));
    for slot in ["test-scope", "review-order"] {
        let key = Key::parse(&format!("sealed-{slot}")).unwrap();
        let rev = records.get(&key).unwrap().unwrap().revision;
        records
            .put(&key, "bound-invalid-fixture", Some(&rev))
            .unwrap();
    }
    for slot in ["test-scope", "review-order"] {
        let review = home.request(json!({"action":"inspect_damaged","slot":slot}));
        let tokens = &review["ok"]["revisions"];
        assert_eq!(tokens.as_array().unwrap().len(), 1);
        assert!(!review.to_string().contains("bound-invalid-fixture"));
        let receipt =
            home.request(json!({"action":"forget_damaged","slot":slot,"expected":tokens}));
        assert_eq!(receipt, json!({"ok":{"forgotten":true}}));
        let snapshot = home.request(json!({"action":"snapshot"}));
        assert!(!snapshot.to_string().contains(tokens[0].as_str().unwrap()));
        assert!(!snapshot.to_string().contains("bound-invalid-fixture"));
        if slot == "test-scope" {
            assert!(
                records
                    .get(&Key::parse("index-workflow").unwrap())
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                home.request(json!({"action":"topic","topic":"workflow"}))["error"],
                "unavailable"
            );
        }
        assert_eq!(
            home.request(json!({"action":"topic","topic":"writing"})),
            writing
        );
        assert_eq!(
            home.request(json!({"action":"inspect","slot":"reference-order"})),
            good
        );
    }
    let current = home.request(json!({"action":"topic","topic":"workflow"}));
    assert_eq!(current["ok"]["entries"], json!([good["ok"]["entry"]]));
    assert!(current["ok"]["document"].is_object());
}

#[test]
fn project_override_checks_bind_a_private_snapshot_without_returning_values() {
    use harmony_memory::serve_project;

    let home = Home::new();
    let a = "c".repeat(64);
    let b = "d".repeat(64);
    let call = |project: &str, body: Value| -> Value {
        let mut response = Vec::new();
        serve_project(
            &home.0,
            project,
            || true,
            Cursor::new(body.to_string()),
            &mut response,
        )
        .unwrap();
        serde_json::from_slice(&response).unwrap()
    };
    assert_eq!(
        call(
            &a,
            json!({"action":"set", "slot":"review-order", "value":"file-by-file", "expected":null})
        ),
        json!({"ok":{"saved":true}})
    );
    let saved = call(&a, json!({"action":"inspect", "slot":"review-order"}));
    let revision = saved["ok"]["override"]["revision"].as_str().unwrap();
    let check = json!({"slot":"review-order", "revision":revision});
    let both = json!({"action":"check_overrides", "checks":[check.clone(), {"slot":"test-scope", "revision":"0".repeat(32)}]});
    assert_eq!(
        call(&a, both.clone()),
        json!({"ok":{"results":[
            {"slot":"review-order","status":"current"}, {"slot":"test-scope","status":"changed"}
        ]}})
    );
    assert_eq!(
        call(&b, both),
        json!({"ok":{"results":[
            {"slot":"review-order","status":"changed"}, {"slot":"test-scope","status":"changed"}
        ]}})
    );
    assert_eq!(
        call(
            &a,
            json!({"action":"check_overrides", "checks":[check.clone(), check]})
        ),
        json!({"error":"unsupported_preference"})
    );
}
