#![cfg(all(target_os = "linux", feature = "preferences"))]

mod support;
use std::path::Path;
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
};
use support::Home;

#[test]
fn isolated_terminal_toolchain_and_project_inputs_are_opt_in() {
    use harmony_storage::{PreferencesSource, load_preferences};
    let home = Home::new();
    let dir = home.path().join(".pi/harmony");
    let file = dir.join("preferences.toml");
    let project = home.path().join("fixture-project");
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir(&project).unwrap();
    for (inputs, valid) in [
        (r#"["Cargo.toml","src/lib.rs"]"#, true),
        (r#"["../external.txt"]"#, false),
        (r#"["config/.env"]"#, false),
        (r#"["credentials/example.txt"]"#, false),
        (r#"["/absolute.txt"]"#, false),
        (r#"["src/lib.rs","src/lib.rs"]"#, false),
    ] {
        fs::write(&file, format!(
            "version = 1\n[tools.terminal]\nsystem_toolchain = true\n[[projects]]\nroot = {project:?}\nterminal_files = {inputs}\n"
        )).unwrap();
        let (source, settings) = load_preferences(Some(home.path()));
        if valid {
            assert_eq!(source, PreferencesSource::File);
            assert!(settings.tools.terminal.system_toolchain);
            assert_eq!(
                settings.projects[0].terminal_files.as_deref().unwrap(),
                ["Cargo.toml", "src/lib.rs"]
            );
        } else {
            assert_eq!(source, PreferencesSource::Invalid);
            assert!(!settings.tools.terminal.system_toolchain);
        }
    }
}

#[test]
fn approval_preferences_default_to_permissive_and_invalid_is_strict() {
    use harmony_storage::{PreferencesSource, load_preferences};
    let home = Home::new();
    let root = home.path().join(".pi/harmony");
    let file = root.join("preferences.toml");
    let (source, defaults) = load_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::Defaults);
    assert_eq!(
        defaults.approvals.mode,
        harmony_storage::ApprovalMode::Permissive
    );
    assert!(defaults.approvals.high_risk.remember_http_credentials);
    assert!(!defaults.approvals.high_risk.reuse_http_batch_review);
    assert!(!defaults.approvals.moderate_risk.confirm_ssh_listings);
    assert_eq!(defaults.tools.read.default_lines, 2_000);
    assert_eq!(defaults.tools.terminal.foreground_wait_ms, 5_000);
    assert!(!defaults.tools.terminal.system_toolchain);
    assert!(defaults.harness.announce_instruction_reload);
    assert!(defaults.harness.announce_terminal_job_start);
    assert!(defaults.harness.show_sidebar);
    assert!(!root.exists());

    fs::create_dir_all(&root).unwrap();
    let fixture = b"version = 1\n[approvals]\nmode = \"strict\"\n[approvals.low_risk]\nremember_questions = false\n[approvals.moderate_risk]\nconfirm_ssh_listings = true\n[tools.read]\ndefault_lines = 2\n[tools.terminal]\nforeground_wait_ms = 0\n[harness]\nannounce_instruction_reload = false\n";
    fs::write(&file, fixture).unwrap();
    let (source, settings) = load_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::File);
    assert_eq!(
        settings.approvals.mode,
        harmony_storage::ApprovalMode::Strict
    );
    assert!(!settings.approvals.low_risk.remember_questions);
    assert!(settings.approvals.low_risk.remember_text_reads);
    assert!(settings.approvals.moderate_risk.confirm_ssh_listings);
    assert!(settings.approvals.high_risk.remember_ssh_approvals);
    assert_eq!(settings.tools.read.default_lines, 2);
    assert_eq!(settings.tools.terminal.foreground_wait_ms, 0);
    assert!(!settings.harness.announce_instruction_reload);
    assert!(settings.harness.announce_terminal_job_start);
    assert!(settings.harness.show_sidebar);
    assert_eq!(fs::read(&file).unwrap(), fixture);
    assert!(!root.join("storage").exists());
    assert!(!settings.approvals.high_risk.reuse_http_batch_review);
    fs::write(
        &file,
        "version = 1\n[approvals.high_risk]\nreuse_http_batch_review = true\n",
    )
    .unwrap();
    assert!(
        load_preferences(Some(home.path()))
            .1
            .approvals
            .high_risk
            .reuse_http_batch_review
    );

    for invalid in [
        "version = 2",
        "version = 1\n[approvals]\nmode = \"unknown\"",
        "[approvals.low_risk]\nremember_questions = false",
        "version = 1\n[approvals.high_risk]\nunknown = false",
        "version = 1\n[approvals.high_risk]\nreuse_http_batch_review = 1",
        "version = 1\n[approvals.high_risk]\nconfirm_ssh_commands = \"true\"",
        "version = 1\n[approvals.high_risk]\nconfirm_ssh_commands = true\nconfirm_ssh_commands = false",
        "version = 1\n[approvals.high_risk]\nforce_ask = false",
        "version = 1\n[tools.read]\ndefault_lines = 0",
        "version = 1\n[tools.read]\ndefault_lines = 2001",
        "version = 1\n[tools.terminal]\nforeground_wait_ms = 15001",
        "version = 1\n[tools.terminal]\ntimeout_ms = 1000",
        "version = 1\n[harness]\nannounce_instruction_reload = 1",
    ] {
        fs::write(&file, invalid).unwrap();
        let (source, effective) = load_preferences(Some(home.path()));
        assert_eq!(source, PreferencesSource::Invalid);
        assert_eq!(
            effective.approvals.mode,
            harmony_storage::ApprovalMode::Strict
        );
        assert!(effective.approvals.high_risk.confirm_ssh_commands);
        assert!(!effective.approvals.high_risk.remember_http_approvals);
        assert!(!effective.approvals.high_risk.reuse_http_batch_review);
        assert!(!effective.approvals.low_risk.remember_questions);
    }
}

#[test]
fn preference_loader_rejects_untrusted_files_and_oversized_content() {
    use harmony_storage::{PreferencesSource, load_preferences};
    let home = Home::new();
    let outside = Home::new();
    let folder = home.path().join(".pi/harmony");
    fs::create_dir_all(&folder).unwrap();
    let file = folder.join("preferences.toml");
    let sentinel = outside.path().join("fixture.toml");
    fs::write(&sentinel, b"version = 1").unwrap();
    symlink(&sentinel, &file).unwrap();
    assert_eq!(
        load_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    fs::remove_file(&file).unwrap();
    fs::hard_link(&sentinel, &file).unwrap();
    assert_eq!(
        load_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    fs::remove_file(&file).unwrap();
    fs::write(&file, b"version = 1").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o666)).unwrap();
    assert_eq!(
        load_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&file, vec![b' '; 17 * 1024]).unwrap();
    assert_eq!(
        load_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    assert_eq!(fs::read(&sentinel).unwrap(), b"version = 1");
}

#[test]
fn initializes_preferences_once_under_a_private_directory() {
    use harmony_storage::{ApprovalMode, PreferencesSource, initialize_preferences};
    let home = Home::new();
    let path = home.path();
    std::thread::scope(|scope| {
        let children: Vec<_> = (0..6)
            .map(|_| scope.spawn(|| initialize_preferences(Some(path))))
            .collect();
        for child in children {
            let (source, config) = child.join().unwrap();
            assert_eq!(source, PreferencesSource::File);
            assert_eq!(config.approvals.mode, ApprovalMode::Permissive);
        }
    });
    let folder = path.join(".pi/harmony");
    let file = folder.join("preferences.toml");
    let template = fs::read_to_string(&file).unwrap();
    assert!(template.contains("# Harmony operator preferences"));
    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&file), 0o600);
    assert_eq!(mode(&folder), 0o700);
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);

    for (text, expected) in [
        (
            "# user edit\nversion = 1\n[approvals]\nmode = \"strict\"\n",
            PreferencesSource::File,
        ),
        (
            "# intentionally invalid\nversion = 99\n",
            PreferencesSource::Invalid,
        ),
    ] {
        fs::write(&file, text).unwrap();
        let (source, config) = initialize_preferences(Some(path));
        assert_eq!(source, expected);
        assert_eq!(config.approvals.mode, ApprovalMode::Strict);
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
    }
    assert!(!folder.join("storage").exists());
}

#[test]
fn initialization_does_not_follow_links_or_write_in_shared_locations() {
    use harmony_storage::{PreferencesSource, initialize_preferences};
    let home = Home::new();
    let outside = Home::new();
    let pi = home.path().join(".pi");
    symlink(outside.path(), &pi).unwrap();
    assert_eq!(
        initialize_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    fs::remove_file(&pi).unwrap();
    fs::create_dir(&pi).unwrap();
    let harmony = pi.join("harmony");
    fs::create_dir(&harmony).unwrap();
    fs::set_permissions(&harmony, fs::Permissions::from_mode(0o777)).unwrap();
    assert_eq!(
        initialize_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    assert_eq!(fs::read_dir(&harmony).unwrap().count(), 0);
    fs::set_permissions(&harmony, fs::Permissions::from_mode(0o700)).unwrap();
    let sentinel = outside.path().join("keep");
    fs::write(&sentinel, "untouched").unwrap();
    symlink(&sentinel, harmony.join("preferences.toml")).unwrap();
    assert_eq!(
        initialize_preferences(Some(home.path())).0,
        PreferencesSource::Invalid
    );
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "untouched");
}

#[test]
fn preferences_report_safe_diagnostics_and_validate_project_roots() {
    use harmony_storage::{PreferencesSource, inspect_preferences};
    let home = Home::new();
    let folder = home.path().join(".pi/harmony");
    fs::create_dir_all(&folder).unwrap();
    let file = folder.join("preferences.toml");
    let project = home.path().canonicalize().unwrap().join("project");
    fs::create_dir(&project).unwrap();
    let alias = project.with_file_name("alias");
    symlink(&project, &alias).unwrap();
    let non_directory = project.with_file_name("not-a-directory");
    fs::write(&non_directory, b"fixture").unwrap();
    fs::write(&file, format!(
        "version = 1\n[approvals.review]\nread = true\n[[projects]]\nroot = {:?}\nmode = \"strict\"\n[projects.review]\npatch = true\n", project.to_str().unwrap()
    )).unwrap();
    let (source, prefs, diagnostic) = inspect_preferences(Some(home.path()), false);
    assert_eq!(source, PreferencesSource::File);
    assert!(diagnostic.is_none());
    assert!(prefs.approvals.review.read);
    assert_eq!(prefs.projects[0].root, project.to_str().unwrap());
    assert_eq!(
        prefs.projects[0].mode,
        Some(harmony_storage::ApprovalMode::Strict)
    );
    assert!(prefs.projects[0].review.patch);
    let missing = project.with_file_name("missing");
    for bad_root in [
        "/",
        "/tmp/../project",
        "/tmp/project/",
        "relative",
        alias.to_str().unwrap(),
        missing.to_str().unwrap(),
        non_directory.to_str().unwrap(),
    ] {
        fs::write(
            &file,
            format!("version = 1\n[[projects]]\nroot = {bad_root:?}\n"),
        )
        .unwrap();
        let (source, _, diagnostic) = inspect_preferences(Some(home.path()), false);
        assert_eq!(source, PreferencesSource::Invalid);
        assert_eq!(diagnostic.unwrap().field, Some("projects"));
    }
    fs::write(
        &file,
        "version = 1\n[tools.read]\ndefault_lines = \"private-fixture\"\n",
    )
    .unwrap();
    let (source, _, diagnostic) = inspect_preferences(Some(home.path()), false);
    assert_eq!(source, PreferencesSource::Invalid);
    let diagnostic = diagnostic.unwrap();
    assert_eq!(diagnostic.code, "toml");
    assert_eq!(diagnostic.line, Some(3));
    assert!(!format!("{diagnostic:?}").contains("private-fixture"));
}

#[test]
fn memory_and_knowledge_are_independent_and_fail_closed_on_invalid_preferences() {
    use harmony_storage::{PreferencesSource, initialize_preferences, load_preferences};
    let home = Home::new();
    let root = home.path().join(".pi/harmony");
    let path = root.join("preferences.toml");
    let (source, defaults) = load_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::Defaults);
    assert!(defaults.features.memory && defaults.features.knowledge);
    let (source, initialized) = initialize_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::File);
    assert!(initialized.features.memory && initialized.features.knowledge);
    let generated = fs::read_to_string(&path).unwrap();
    assert!(generated.contains("[features]\nmemory") || generated.contains("[features]\n#"));
    for (toml, memory, knowledge) in [
        ("version = 1", true, true),
        ("version = 1\n[features]\nmemory = false", false, true),
        ("version = 1\n[features]\nknowledge = false", true, false),
        (
            "version = 1\n[features]\nmemory = false\nknowledge = false",
            false,
            false,
        ),
    ] {
        fs::write(&path, toml).unwrap();
        let (source, settings) = load_preferences(Some(home.path()));
        assert_eq!(source, PreferencesSource::File);
        assert_eq!(
            (settings.features.memory, settings.features.knowledge),
            (memory, knowledge)
        );
    }
    fs::write(&path, "version = 1\n[features]\nmemory = \"false\"").unwrap();
    let (source, settings) = load_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::Invalid);
    assert!(!settings.features.memory && !settings.features.knowledge);
    assert!(!root.join("storage").exists());
}

#[test]
fn session_retention_defaults_overrides_and_ranges() {
    use harmony_storage::{PreferencesSource, initialize_preferences, inspect_preferences};
    let home = Home::new();
    let (source, prefs) = initialize_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::File);
    assert!(prefs.session_retention.auto_cleanup);
    assert!(prefs.session_retention.confirm_auto_cleanup);
    assert!(prefs.session_retention.notify_auto_deletion);
    assert_eq!(prefs.session_retention.delete_after_days, 30);
    assert_eq!(prefs.session_retention.archive_after_days, 30);
    assert_eq!(prefs.session_retention.startup_check_hours, 24);
    let path = home.path().join(".pi/harmony/preferences.toml");
    for (table, days, hours) in [
        ("", 30, 24),
        ("archive_after_days = 60", 60, 24),
        ("startup_check_hours = 0", 30, 0),
        (
            "archive_after_days = 3650\nstartup_check_hours = 720",
            3650,
            720,
        ),
    ] {
        fs::write(
            &path,
            format!("version = 1\n[session_retention]\n{table}\n"),
        )
        .unwrap();
        let (source, prefs, _) = inspect_preferences(Some(home.path()), false);
        assert_eq!(source, PreferencesSource::File);
        assert_eq!(prefs.session_retention.archive_after_days, days);
        assert_eq!(prefs.session_retention.startup_check_hours, hours);
    }
    for (key, value) in [
        ("archive_after_days", 0),
        ("archive_after_days", 3651),
        ("delete_after_days", 0),
        ("delete_after_days", 3651),
        ("startup_check_hours", 721),
    ] {
        fs::write(
            &path,
            format!("version = 1\n[session_retention]\n{key} = {value}\n"),
        )
        .unwrap();
        let (source, _, diagnostic) = inspect_preferences(Some(home.path()), false);
        assert_eq!(source, PreferencesSource::Invalid);
        assert_eq!(
            diagnostic.unwrap().field,
            Some(format!("session_retention.{key}").as_str())
        );
    }
}

#[test]
fn knowledge_retention_keeps_defaults_and_rejects_out_of_range_fields() {
    use harmony_storage::{PreferencesSource, initialize_preferences, inspect_preferences};
    let home = Home::new();
    let (source, prefs) = initialize_preferences(Some(home.path()));
    assert_eq!(source, PreferencesSource::File);
    let timing = prefs.knowledge_retention;
    assert_eq!(timing.max_archived_records, 2_000);
    assert_eq!(
        (
            timing.task_archive_after_days,
            timing.draft_archive_after_days,
            timing.purge_after_days
        ),
        (7, 30, 30)
    );

    let file = home.path().join(".pi/harmony/preferences.toml");
    fs::write(&file, "version = 1\n[knowledge_retention]\ntask_archive_after_days = 1\npurge_after_days = 3650\nmax_archived_records = 1\n").unwrap();
    let (source, prefs, _) = inspect_preferences(Some(home.path()), false);
    assert_eq!(source, PreferencesSource::File);
    let timing = prefs.knowledge_retention;
    assert_eq!(timing.max_archived_records, 1);
    assert_eq!(
        (
            timing.task_archive_after_days,
            timing.draft_archive_after_days,
            timing.purge_after_days
        ),
        (1, 30, 3650)
    );
    for (key, value) in [
        ("task_archive_after_days", 0),
        ("draft_archive_after_days", 3651),
        ("purge_after_days", 0),
        ("max_archived_records", 0),
        ("max_archived_records", 10_001),
    ] {
        fs::write(
            &file,
            format!("version = 1\n[knowledge_retention]\n{key} = {value}\n"),
        )
        .unwrap();
        let (source, prefs, diagnostic) = inspect_preferences(Some(home.path()), false);
        assert_eq!(source, PreferencesSource::Invalid);
        assert!(!prefs.features.knowledge);
        assert_eq!(
            diagnostic.unwrap().field,
            Some(format!("knowledge_retention.{key}").as_str())
        );
    }
}

#[test]
fn preference_edits_refuse_stale_revisions_and_symlink_replacements() {
    use harmony_storage::{PreferenceValue, edit_preferences, editable_preferences};
    let home = Home::new();
    let source = Home::new();
    let root = home.path().join(".pi/harmony");
    let file = root.join("preferences.toml");
    let unrelated = source.path().join("example.toml");
    fs::create_dir_all(&root).unwrap();
    let original = format!(
        "version = 1\n[tools.read]\ndefault_lines = 80 # preserve\n[[projects]]\nroot = {:?}\nmode = \"strict\"\n",
        source.path().to_str().unwrap(),
    );
    fs::write(&file, &original).unwrap();
    let (rev, _) = editable_preferences(home.path()).unwrap();
    edit_preferences(
        home.path(),
        &rev,
        "tools.read.default_lines",
        PreferenceValue::Integer(120),
    )
    .unwrap();
    let updated = original.replace("80 #", "120 #");
    assert_eq!(fs::read_to_string(&file).unwrap(), updated);
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        edit_preferences(
            home.path(),
            &rev,
            "tools.read.default_lines",
            PreferenceValue::Integer(200)
        )
        .unwrap_err()
        .code,
        "changed",
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), updated);
    let (rev, _) = editable_preferences(home.path()).unwrap();
    fs::remove_file(&file).unwrap();
    fs::write(&unrelated, &original).unwrap();
    symlink(&unrelated, &file).unwrap();
    assert!(
        edit_preferences(
            home.path(),
            &rev,
            "tools.read.default_lines",
            PreferenceValue::Integer(200)
        )
        .is_err()
    );
    assert_eq!(fs::read_to_string(&unrelated).unwrap(), original);
}

#[test]
fn preference_editor_respects_an_owner_read_only_file() {
    use harmony_storage::{PreferenceValue, edit_preferences, editable_preferences};
    let home = Home::new();
    let root = home.path().join(".pi/harmony");
    fs::create_dir_all(&root).unwrap();
    let file = root.join("preferences.toml");
    let original = "version = 1\n";
    fs::write(&file, original).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o400)).unwrap();
    let (revision, _) = editable_preferences(home.path()).unwrap();
    assert_eq!(
        edit_preferences(
            home.path(),
            &revision,
            "features.memory",
            PreferenceValue::Boolean(false)
        )
        .unwrap_err()
        .code,
        "unsafe_location"
    );
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o400
    );
    assert_eq!(fs::read_to_string(file).unwrap(), original);
}
