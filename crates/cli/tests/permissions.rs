use serde_json::{Value, json};
use std::{
    io::Write,
    process::{Command, Stdio},
};

fn check(policy: &str, action: &str, resources: Value) -> Value {
    run_policy(
        policy,
        json!({ "id":"review","version":1,"operation":"permissions.check",
        "params": { "action": action, "resources": resources } }),
    )
}

fn run_policy(policy: &str, request: Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .env("HARMONY_PERMISSION_RULES", policy)
        .env_remove("HARMONY_READ_ROOT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{}", request).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn profile_probe_checks_only_a_named_launch_registry() {
    let request = |profile: &str| {
        json!({"id":"profile","version":1,"operation":"permissions.profile_exists",
            "params":{"profile":profile}})
    };
    let rules = r#"{"profile":"main","profiles":{"main":[],"leaf":[]}}"#;
    assert_eq!(
        run_policy(rules, request("leaf"))["result"],
        json!({"exists":true})
    );
    assert_eq!(
        run_policy(rules, request("unknown"))["result"],
        json!({"exists":false})
    );
    assert_eq!(
        run_policy(r#"{"profiles":{"leaf":[]}}"#, request("leaf"))["result"],
        json!({"exists":false})
    );
    let mut bad = request("leaf");
    bad["params"]["allow"] = json!(true);
    assert_eq!(run_policy(rules, bad)["error"]["code"], "invalid_request");
}

#[test]
fn operator_policy_restricts_but_cannot_waive_tool_approval() {
    let rules = r#"{
        "rules": [
            {"action":"question","resource":"operator","effect":"ask"},
            {"action":"web.*","resource":"*","effect":"allow"},
            {"action":"patch.apply","resource":"private/*","effect":"deny"}
        ],
        "hard_deny": [{"action":"web.fetch","resource":"https://example.org/private/*","effect":"deny"}]
    }"#;
    assert_eq!(
        check(rules, "question", json!(["operator"]))["result"]["effect"],
        "ask"
    );
    assert_eq!(
        check(rules, "web.search", json!(["test"]))["result"]["effect"],
        "ask"
    );
    assert_eq!(
        check(rules, "web.fetch", json!(["https://example.org/private/a"]))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        check(rules, "patch.apply", json!(["public/a", "private/a"]))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        check(rules, "other", json!(["resource"]))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        check(rules, "question", json!([]))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        check("bad", "question", json!(["operator"]))["error"]["code"],
        "invalid_permission_policy"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn action_handlers_enforce_normalized_scope_without_network_or_mutations() {
    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let temp =
        Temp(std::env::temp_dir().join(format!("harmony-permissions-{}", std::process::id())));
    std::fs::create_dir(&temp.0).unwrap();
    let root = temp.0.as_path();
    std::fs::create_dir(root.join("reserved")).unwrap();
    std::fs::write(root.join("reserved/fixture.txt"), "reserved fixture").unwrap();
    std::fs::write(root.join("visible.txt"), "visible fixture").unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(root)
        // Use the disposable fixture, not the operator's WebSearch key store.
        .env("HOME", root)
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[
            {"action":"read","resource":"reserved","effect":"deny"},
            {"action":"patch.apply","resource":"planned.txt","effect":"deny"},
            {"action":"web.fetch","resource":"https://example.org/","effect":"deny"},
            {"action":"web.search","resource":"fixture","effect":"deny"}
        ]}"#,
        )
        .env("HARMONY_APPLY_PATCH_TRUSTED", "1")
        .env("HARMONY_APPLY_PATCH_ROOT", root)
        .env("HARMONY_TERMINAL_TRUSTED", "1")
        .env("HARMONY_TERMINAL_ROOT", root)
        .env("HARMONY_WEBFETCH_ENABLED", "1")
        .env_remove("HARMONY_REQUIRE_READ_ROOT")
        .env_remove("HARMONY_READ_ROOT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let cases = [
        ("read.file", json!({"path":"reserved/./fixture.txt"})),
        ("read.file", json!({"path":"visible.txt"})),
        ("fs.list", json!({"path":"."})),
        ("fs.find", json!({"path":".","pattern":"*.txt"})),
        (
            "fs.grep",
            json!({"path":".","pattern":"fixture","literal":true}),
        ),
        (
            "patch.preview",
            json!({"patchText":"*** Begin Patch\n*** Add File: planned.txt\n+planned\n*** End Patch\n"}),
        ),
        ("terminal.prepare", json!({"command":"printf harmless"})),
        (
            "webfetch.get",
            json!({"url":"https://example.org/#ignored"}),
        ),
        ("websearch.query", json!({"query":" fixture "})),
    ];
    let count = cases.len();
    for (i, (op, params)) in cases.into_iter().enumerate() {
        writeln!(
            input,
            "{}",
            json!({"id":i.to_string(),"version":1,"operation":op,"params":params})
        )
        .unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let results: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(results.len(), count);
    for i in [0, 5, 6, 7, 8] {
        assert_eq!(
            results[i]["error"]["code"], "permission_denied",
            "{i}: {:?}",
            results[i]
        );
    }
    for result in &results[1..=4] {
        assert_eq!(result["status"], "ok", "{result:?}");
        assert!(result.to_string().contains("visible"));
        assert!(!result.to_string().contains("reserved"));
    }
    assert!(!root.join("planned.txt").exists());

    let mut sub = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(root.join("reserved"))
        .env_clear()
        .env("HARMONY_READ_ROOT", root)
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[{"action":"read","resource":"reserved","effect":"deny"}]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        sub.stdin.take().unwrap(),
        "{}",
        json!({
            "id":"normalized","version":1,"operation":"read.file","params":{"path":"fixture.txt"}
        })
    )
    .unwrap();
    let output = sub.wait_with_output().unwrap();
    assert!(output.status.success());
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(response["error"]["code"], "permission_denied");
}

#[test]
fn profiles_and_session_rules_are_ordered_and_unknown_profiles_fail_closed() {
    let policy = r#"{
        "profile":"primary",
        "rules":[{"action":"read","resource":"*","effect":"deny"}],
        "profiles":{"primary":[{"action":"read","resource":"guide.md","effect":"allow"}]},
        "session":[{"action":"question","resource":"operator","effect":"ask"}],
        "hard_deny":[{"action":"read","resource":"blocked.md","effect":"deny"}]
    }"#;
    assert_eq!(
        check(policy, "read", json!(["guide.md"]))["result"]["effect"],
        "allow"
    );
    assert_eq!(
        check(policy, "read", json!(["blocked.md"]))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        check(policy, "question", json!(["operator"]))["result"]["effect"],
        "ask"
    );
    assert_eq!(
        check(r#"{"profile":"missing"}"#, "question", json!(["operator"]))["error"]["code"],
        "invalid_permission_policy"
    );
}

#[test]
fn exact_saved_grants_settle_only_ask_and_managed_policy_can_forbid_replay() {
    let project = std::env::current_dir().unwrap();
    let mut policy = json!({
        "profile":"primary",
        "profiles":{"primary":[{"action":"question","resource":"operator","effect":"ask"}]},
        "saved":[{"project":project,"profile":"primary","action":"question","resource":"operator"}]
    });
    let effect = |policy: &Value| {
        check(&policy.to_string(), "question", json!(["operator"]))["result"]["effect"].clone()
    };
    assert_eq!(effect(&policy), "allow");
    policy["no_save"] = json!([{"action":"question","resource":"operator","effect":"deny"}]);
    assert_eq!(effect(&policy), "ask");
    policy["no_save"] = json!([]);
    policy["force_ask"] = json!([{"action":"question","resource":"operator","effect":"ask"}]);
    assert_eq!(effect(&policy), "ask");
    policy["force_ask"] = json!([]);
    policy["hard_deny"] = json!([{"action":"question","resource":"operator","effect":"deny"}]);
    assert_eq!(effect(&policy), "deny");
    policy["hard_deny"] = json!([]);
    policy["saved"][0]["project"] = json!("/nonmatching-harmony-project");
    assert_eq!(effect(&policy), "ask");
    policy["saved"] = json!([]);
    assert_eq!(effect(&policy), "ask");
}

#[test]
fn unknown_action_is_reported_with_layer_and_index() {
    let policy = r#"{"hard_deny":[{"action":"read.file","resource":"*","effect":"deny"}]}"#;
    let result = check(policy, "read", json!(["note.txt"]));
    assert_eq!(result["error"]["code"], "invalid_permission_policy");
    assert_eq!(
        result["error"]["data"],
        json!({"layer":"hard_deny","index":0})
    );
}

#[test]
fn question_grant_needs_the_runner_to_be_inside_its_configured_root() {
    let here = std::env::current_dir().unwrap();
    let policy = json!({
        "profile":"primary",
        "profiles":{"primary":[{"action":"question","resource":"operator","effect":"ask"}]},
        "saved":[{"project":here,"profile":"primary","action":"question","resource":"operator"}]
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(here.parent().unwrap())
        .env("HARMONY_READ_ROOT", &here)
        .env("HARMONY_PERMISSION_RULES", policy.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        json!({
            "id":"question","version":1,"operation":"permissions.check",
            "params":{"action":"question","resources":["operator"]}
        })
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(response["result"]["effect"], "ask");
}

#[test]
fn standing_metadata_is_only_available_for_an_eligible_named_ask() {
    let mut policy = json!({
        "profile":"primary",
        "profiles":{"primary":[{"action":"question","resource":"operator","effect":"ask"}]}
    });
    let question = |policy: &Value| {
        check(&policy.to_string(), "question", json!(["operator"]))["result"].clone()
    };
    let initial = question(&policy);
    assert_eq!(initial["effect"], "ask");
    assert_eq!(initial["standing"]["profile"], "primary");
    for (key, effect, expected) in [
        ("no_save", "deny", "ask"),
        ("force_ask", "ask", "ask"),
        ("hard_deny", "deny", "deny"),
    ] {
        policy[key] = json!([{"action":"question","resource":"operator","effect":effect}]);
        let result = question(&policy);
        assert_eq!(result["effect"], expected);
        assert!(result.get("standing").is_none());
        policy.as_object_mut().unwrap().remove(key);
    }
    assert!(
        check(
            &policy.to_string(),
            "question",
            json!(["operator", "extra"])
        )["result"]
            .get("standing")
            .is_none()
    );
}

#[test]
fn primary_catalogue_projects_named_rules_without_authorizing_resources() {
    let rules = r#"{
        "profile":"primary",
        "profiles":{"primary":[
            {"action":"read","resource":"guide.md","effect":"allow"},
            {"action":"plan.read","resource":"branch","effect":"allow"},
            {"action":"plan.write","resource":"branch","effect":"ask"},
            {"action":"web.*","resource":"*","effect":"allow"}
        ]},
        "hard_deny":[{"action":"web.*","resource":"**","effect":"deny"}]
    }"#;
    let frame = |operation| json!({"id":"profile","version":1,"operation":operation});
    let result = run_policy(rules, frame("permissions.primary"));
    assert_eq!(
        result["result"],
        json!({"profile":"primary","actions":["plan.read","read"]})
    );
    assert_eq!(
        check(rules, "read", json!(["private.txt"]))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        run_policy(rules, frame("status"))["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        run_policy(rules, frame("patch.check_syntax"))["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        run_policy(r#"{"profile":"missing"}"#, frame("permissions.primary"))["error"]["code"],
        "invalid_permission_policy"
    );
    let mut forged = frame("permissions.primary");
    forged["params"] = json!({"profile":"another"});
    assert_eq!(
        run_policy(rules, forged)["error"]["code"],
        "invalid_request"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn delegation_scope_requires_a_named_project_and_binds_directory_identity() {
    use std::{fs, path::Path};

    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    let scratch = Scratch(
        std::env::temp_dir().join(format!("harmony-delegation-scope-{}", std::process::id())),
    );
    fs::create_dir(&scratch.0).unwrap();
    let root = scratch.0.join("project");
    let sibling = scratch.0.join("sibling");
    let home = scratch.0.join("home");
    let cwd = root.join("sub");
    for path in [&cwd, &sibling, &home] {
        fs::create_dir_all(path).unwrap();
    }
    let call = |working: &Path, configured: &Path, policy: &str, params: Option<Value>| -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .env_clear()
            .env("HOME", &home)
            .env("HARMONY_READ_ROOT", configured)
            .env("HARMONY_PERMISSION_RULES", policy)
            .current_dir(working)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut frame =
            json!({"id":"scope","version":1,"operation":"permissions.delegation_scope"});
        if let Some(params) = params {
            frame["params"] = params;
        }
        writeln!(child.stdin.take().unwrap(), "{frame}").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let named = r#"{"profile":"primary","profiles":{"primary":[]}}"#;
    let accepted = call(&cwd, &root, named, None);
    assert_eq!(accepted["status"], "ok", "{accepted}");
    assert_eq!(
        accepted["result"]["cwd"],
        cwd.canonicalize().unwrap().to_str().unwrap()
    );
    assert_eq!(call(&cwd, &root, named, None)["result"], accepted["result"]);
    assert_eq!(
        call(&sibling, &root, named, None)["error"]["code"],
        "workspace_required"
    );
    assert_eq!(
        call(&cwd, &scratch.0, named, None)["error"]["code"],
        "workspace_required"
    );
    assert_eq!(
        call(&cwd, &root, "{}", None)["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        call(&cwd, &root, named, Some(json!({"root": sibling})))["error"]["code"],
        "invalid_request"
    );

    fs::rename(&cwd, root.join("retired")).unwrap();
    fs::create_dir(&cwd).unwrap();
    let replacement = call(&cwd, &root, named, None);
    assert_eq!(replacement["result"]["cwd"], accepted["result"]["cwd"]);
    assert_ne!(
        replacement["result"]["cwd_identity"],
        accepted["result"]["cwd_identity"]
    );
}

#[test]
fn secondary_policy_intersects_without_inheriting_saved_approvals() {
    let here = std::env::current_dir().unwrap();
    let policy = json!({
        "profile":"primary",
        "profiles":{
            "primary":[
                {"action":"read","resource":"*","effect":"allow"},
                {"action":"read","resource":"sealed.txt","effect":"deny"},
                {"action":"question","resource":"operator","effect":"ask"}
            ],
            "worker":[
                {"action":"read","resource":"*","effect":"allow"},
                {"action":"read","resource":"pause.txt","effect":"ask"},
                {"action":"read","resource":"strict.txt","effect":"deny"},
                {"action":"read","resource":"strict.txt","effect":"allow"},
                {"action":"question","resource":"operator","effect":"allow"}
            ]
        },
        "saved":[{"project":here,"profile":"primary","action":"question","resource":"operator"}]
    });
    let call = |action, resource, secondary: Value| {
        run_policy(
            &policy.to_string(),
            json!({
                "id":"secondary","version":1,"operation":"permissions.check",
                "params":{"action":action,"resources":[resource],"secondary":secondary}
            }),
        )
    };
    let limits = json!({"profile":"worker","deny":[{"action":"read","resource":"hidden*"}]});
    for (file, effect) in [
        ("plain.txt", "allow"),
        ("pause.txt", "ask"),
        ("strict.txt", "deny"),
        ("sealed.txt", "deny"),
        ("hidden.txt", "deny"),
    ] {
        assert_eq!(
            call("read", file, limits.clone())["result"],
            json!({"effect":effect})
        );
    }
    assert_eq!(
        call("read", "plain.txt", json!({"profile":"missing"}))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        call("question", "operator", limits)["result"],
        json!({"effect":"ask"})
    );
    assert_eq!(
        call("status", "backend", json!({}))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        call(
            "read",
            "plain.txt",
            json!({"deny":[{"action":"read","resource":"*","effect":"allow"}]})
        )["error"]["code"],
        "invalid_request"
    );
}

#[test]
fn explicit_secondary_baseline_does_not_import_primary_actor_or_session_overrides() {
    let policy = json!({
        "profile":"primary", "secondary_baseline":"project",
        "rules":[{"action":"read","resource":"*","effect":"allow"}],
        "profiles":{
            "primary":[
                {"action":"read","resource":"worker-only.txt","effect":"deny"},
                {"action":"read","resource":"primary-only.txt","effect":"allow"},
                {"action":"delegate","resource":"reader","effect":"ask"},
                {"action":"delegate","resource":"blocked","effect":"deny"}
            ],
            "project":[
                {"action":"read","resource":"primary-only.txt","effect":"deny"},
                {"action":"question","resource":"operator","effect":"allow"}
            ],
            "reader":[
                {"action":"read","resource":"*","effect":"allow"},
                {"action":"delegate","resource":"*","effect":"allow"},
                {"action":"question","resource":"operator","effect":"allow"}
            ]
        },
        "session":[{"action":"read","resource":"temporary.txt","effect":"deny"}],
        "hard_deny":[{"action":"read","resource":"managed-secret.txt","effect":"deny"}],
        "force_ask":[{"action":"read","resource":"managed-review.txt","effect":"ask"}]
    });
    let call = |policy: &Value, action: &str, resource: &str, limits: Option<Value>| {
        let mut params = json!({"action":action, "resources":[resource]});
        if let Some(limits) = limits {
            params["secondary"] = limits;
        }
        run_policy(
            &policy.to_string(),
            json!({
                "id":"baseline","version":1,"operation":"permissions.check","params":params
            }),
        )
    };
    let reader =
        json!({"profile":"reader","deny":[{"action":"read","resource":"agent-denied.txt"}]});
    for (path, primary, secondary) in [
        ("worker-only.txt", "deny", "allow"),
        ("primary-only.txt", "allow", "deny"),
        ("temporary.txt", "deny", "allow"),
        ("managed-secret.txt", "deny", "deny"),
        ("managed-review.txt", "ask", "ask"),
        ("agent-denied.txt", "allow", "deny"),
    ] {
        assert_eq!(
            call(&policy, "read", path, None)["result"]["effect"],
            primary
        );
        assert_eq!(
            call(&policy, "read", path, Some(reader.clone()))["result"]["effect"],
            secondary
        );
    }
    let role_check = |limits: Value, secondary: bool| {
        let mut params =
            json!({"action":"read","resources":["worker-only.txt"],"primary_child":limits});
        if secondary {
            params["secondary"] = json!({"profile":"reader"});
        }
        run_policy(
            &policy.to_string(),
            json!({
                "id":"primary-child","version":1,"operation":"permissions.check","params":params
            }),
        )
    };
    assert_eq!(
        role_check(reader.clone(), false)["result"]["effect"],
        "deny"
    );
    assert_eq!(
        role_check(reader.clone(), true)["error"]["code"],
        "invalid_request"
    );
    assert_eq!(
        role_check(Value::Null, false)["error"]["code"],
        "invalid_request"
    );
    assert_eq!(
        call(&policy, "delegate", "reader", Some(reader.clone()))["result"]["effect"],
        "ask"
    );
    assert_eq!(
        call(&policy, "delegate", "blocked", Some(reader.clone()))["result"]["effect"],
        "deny"
    );
    assert_eq!(
        call(&policy, "secret.api", "example", Some(reader.clone()))["result"]["effect"],
        "deny"
    );
    let mut invalid = policy.clone();
    invalid["secondary_baseline"] = json!("absent");
    assert_eq!(
        call(&invalid, "read", "worker-only.txt", Some(reader))["error"]["code"],
        "invalid_permission_policy"
    );
}

#[test]
fn secondary_permission_fields_must_be_omitted_rather_than_null() {
    let policy = json!({
        "profile": "primary",
        "profiles": {"primary": [{"action":"read","resource":"note.txt","effect":"allow"}]}
    })
    .to_string();
    let check = |params: Value| {
        run_policy(
            &policy,
            json!({
                "id":"secondary","version":1,"operation":"permissions.check","params":params
            }),
        )
    };
    assert_eq!(
        check(json!({"action":"read","resources":["note.txt"]}))["result"]["effect"],
        "allow"
    );
    for secondary in [Value::Null, json!({"profile":null})] {
        let result = check(json!({"action":"read","resources":["note.txt"],"secondary":secondary}));
        assert_eq!(result["error"]["code"], "invalid_request");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn replayed_find_names_are_reauthorized_without_repeating_the_search() {
    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let temp =
        Temp(std::env::temp_dir().join(format!("harmony-find-delivery-{}", std::process::id())));
    std::fs::create_dir(&temp.0).unwrap();
    let root = temp.0.join("project");
    let home = temp.0.join("home");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&home).unwrap();
    std::fs::write(root.join("public.txt"), "public fixture").unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
        .current_dir(&root)
        .env("HOME", home)
        .env("HARMONY_READ_ROOT", &root)
        .env(
            "HARMONY_PERMISSION_RULES",
            r#"{"rules":[
            {"action":"read","resource":"reserved","effect":"deny"},
            {"action":"discover","resource":"pending","effect":"ask"}
        ]}"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    for (id, candidate) in ["public.txt", "reserved/file.txt", "pending/file.txt"]
        .into_iter()
        .enumerate()
    {
        writeln!(stdin, "{}", json!({
            "id": id.to_string(), "version": 1, "operation": "fs.find_check_delivery", "require_policy": true,
            "params": {"paths": [candidate]}
        })).unwrap();
    }
    for (id, directory, names) in [
        ("page", ".", json!(["public.txt"])),
        ("empty-revoked-page", "reserved", json!([])),
        ("revoked-entry", ".", json!(["pending"])),
    ] {
        writeln!(stdin, "{}", json!({
            "id": id, "version": 1, "operation": "fs.list_check_delivery", "require_policy": true,
            "params": {"path": directory, "names": names}
        })).unwrap();
    }
    drop(stdin);
    let reply = child.wait_with_output().unwrap();
    assert!(reply.status.success());
    let lines: Vec<Value> = String::from_utf8(reply.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines[0]["result"]["checked"], true);
    assert_eq!(lines[1]["error"]["code"], "permission_denied");
    assert_eq!(lines[2]["error"]["code"], "permission_denied");
    assert_eq!(lines[3]["result"]["checked"], true);
    assert_eq!(lines[4]["error"]["code"], "permission_denied");
    assert_eq!(lines[5]["error"]["code"], "permission_denied");
}

#[cfg(target_os = "linux")]
#[test]
fn grep_receipts_require_original_source_revision_and_current_read_access() {
    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let temp =
        Temp(std::env::temp_dir().join(format!("harmony-grep-delivery-{}", std::process::id())));
    let root = temp.0.join("project");
    let home = temp.0.join("home");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let source = root.join("fixture.txt");
    std::fs::write(&source, "fixture original").unwrap();
    let invoke = |rules: &str, operation: &str, params: Value| -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir(&root)
            .env("HOME", &home)
            .env("HARMONY_READ_ROOT", &root)
            .env("HARMONY_PERMISSION_RULES", rules)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{}", json!({
            "id": "grep-receipt", "version": 1, "operation": operation, "require_policy": true, "params": params
        })).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let captured = invoke(
        "{}",
        "fs.grep_capture",
        json!({
            "path": "fixture.txt", "pattern": "fixture", "literal": true, "limit": 1
        }),
    );
    assert_eq!(
        captured["result"]["result"]["matches"][0]["match"]["text"],
        "fixture original"
    );
    let proof =
        json!({"base": captured["result"]["base"], "sources": captured["result"]["sources"]});
    assert_eq!(
        invoke("{}", "fs.grep_check_delivery", proof.clone())["result"]["checked"],
        true
    );
    let denied = invoke(
        r#"{"hard_deny":[{"action":"read","resource":"fixture.txt","effect":"deny"}]}"#,
        "fs.grep_check_delivery",
        proof.clone(),
    );
    assert_eq!(denied["error"]["code"], "permission_denied");
    std::fs::write(source, "fixture replaced with a different revision").unwrap();
    assert_eq!(
        invoke("{}", "fs.grep_check_delivery", proof)["error"]["code"],
        "stale_discovery"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn neutral_discovery_checks_directory_identity_and_project_relative_policy() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let temp = Temp(
        std::env::temp_dir().join(format!("harmony-neutral-discovery-{}", std::process::id())),
    );
    let root = temp.0.join("root");
    let cwd = root.join("project");
    let home = temp.0.join("home");
    std::fs::create_dir_all(cwd.join("docs")).unwrap();
    std::fs::create_dir(&home).unwrap();
    std::fs::write(cwd.join("docs/fixture.txt"), "fixture").unwrap();
    let base = root.metadata().unwrap();
    let project = cwd.metadata().unwrap();
    let scope = json!({"cwd":cwd,"dev":base.dev().to_string(),"ino":base.ino().to_string(),
        "cwd_dev":project.dev().to_string(),"cwd_ino":project.ino().to_string()});
    let invoke = |scope: &Value, rules: &str, operation: &str, params: Value| -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_harmony"))
            .current_dir("/")
            .env("HOME", &home)
            .env("HARMONY_READ_ROOT", &root)
            .env("HARMONY_DISCOVERY_SCOPE", scope.to_string())
            .env("HARMONY_PERMISSION_RULES", rules)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{}", json!({
            "id":"scope", "version":1, "operation":operation, "params":params, "require_policy":true
        })).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let proof = json!({"paths":["docs/fixture.txt"]});
    assert_eq!(
        invoke(&scope, "{}", "fs.find_check_delivery", proof.clone())["result"]["checked"],
        true
    );
    let policy = r#"{"hard_deny":[{"action":"read","resource":"project/docs","effect":"deny"}]}"#;
    assert_eq!(
        invoke(&scope, policy, "fs.find_check_delivery", proof.clone())["error"]["code"],
        "permission_denied"
    );
    for field in ["cwd_ino", "ino"] {
        let mut different = scope.clone();
        different[field] = json!("0");
        assert_eq!(
            invoke(&different, "{}", "fs.find_check_delivery", proof.clone())["error"]["code"],
            "workspace_required"
        );
    }
    assert_eq!(
        invoke(&scope, "{}", "read.file", json!({}))["error"]["code"],
        "workspace_required"
    );

    // Scoped secondary listings authorize before inspecting metadata or
    // selecting names for cursors, and do not expose raw scan counters.
    let mut child = scope.clone();
    child["secondary_list"] = json!({
        "agent":"reviewer", "directories":["docs","docs/blocked/nested"], "limits":{"profile":"reader","deny":[
            {"action":"discover","resource":"project/docs/blocked"},
            {"action":"read","resource":"project/docs/private.txt"},
            {"action":"discover","resource":"project/docs/other*.txt"}
        ]}
    });
    let launch = json!({
        "profile":"primary","profiles":{"primary":[
            {"action":"delegate","resource":"reviewer","effect":"ask"},
            {"action":"discover","resource":"*","effect":"allow"},
            {"action":"read","resource":"*","effect":"allow"},
            {"action":"read","resource":"project/docs/review.txt","effect":"ask"}
        ],"reader":[
            {"action":"delegate","resource":"reviewer","effect":"ask"},
            {"action":"discover","resource":"*","effect":"allow"},
            {"action":"read","resource":"*","effect":"allow"},
            {"action":"discover","resource":"project/docs/profile-only.txt","effect":"deny"}
        ]},
        "saved":[{"profile":"primary","project":root,"action":"read","resource":"project/docs/review.txt"}]
    }).to_string();
    let query = json!({"path":"docs","limit":1});
    let allowed = invoke(&child, &launch, "fs.list", query.clone());
    assert_eq!(
        allowed["result"],
        json!({"path":"docs","entries":[{"name":"fixture.txt","kind":"file"}],"next_after":null,"skipped_non_utf8":0})
    );
    std::fs::create_dir_all(cwd.join("docs/blocked/nested")).unwrap();
    for name in [
        "private.txt",
        "review.txt",
        "other1.txt",
        "other2.txt",
        "profile-only.txt",
    ] {
        std::fs::write(cwd.join("docs").join(name), "private fixture").unwrap();
    }
    use std::os::unix::ffi::OsStrExt;
    std::fs::write(
        cwd.join("docs")
            .join(std::ffi::OsStr::from_bytes(b"invalid-\xff")),
        "fixture",
    )
    .unwrap();
    assert_eq!(
        invoke(&child, &launch, "fs.list", query)["result"],
        allowed["result"]
    );
    for path in [".", "docs/blocked/nested"] {
        assert_eq!(
            invoke(&child, &launch, "fs.list", json!({"path":path,"limit":1}))["error"]["code"],
            "permission_denied"
        );
    }
    assert_eq!(
        invoke(
            &child,
            &launch,
            "fs.list",
            json!({"path":"docs","limit":17})
        )["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        invoke(
            &child,
            &launch,
            "fs.find",
            json!({"path":"docs","pattern":"*"})
        )["error"]["code"],
        "workspace_required"
    );
    assert_eq!(
        invoke(
            &child,
            &launch,
            "fs.grep_capture",
            json!({"path":"docs","pattern":"fixture"})
        )["error"]["code"],
        "workspace_required"
    );
    let list_proof = |name: &str| json!({"path":"docs","names":[name]});
    assert_eq!(
        invoke(
            &child,
            &launch,
            "fs.list_check_delivery",
            list_proof("fixture.txt")
        )["result"]["checked"],
        true
    );
    for name in ["private.txt", "review.txt", "profile-only.txt"] {
        assert_eq!(
            invoke(&child, &launch, "fs.list_check_delivery", list_proof(name))["error"]["code"],
            "permission_denied"
        );
    }

    let mut recursive = child.clone();
    recursive["secondary_list"]["recursive"] = json!(true);
    let docs = cwd.join("docs");
    std::fs::create_dir(docs.join("public")).unwrap();
    std::fs::create_dir(docs.join("no-rules")).unwrap();
    std::fs::write(docs.join(".gitignore"), "ignored.txt\n").unwrap();
    for name in [
        "ignored.txt",
        "public/deep.txt",
        "blocked/nested/leaf.txt",
        "no-rules/leaf.txt",
        ".hidden.txt",
    ] {
        std::fs::write(docs.join(name), "fixture text").unwrap();
    }
    std::os::unix::fs::symlink(docs.join("fixture.txt"), docs.join("linked.txt")).unwrap();
    std::fs::write(home.join("outside"), "fixture outside").unwrap();
    std::fs::hard_link(home.join("outside"), docs.join("hard.txt")).unwrap();
    recursive["secondary_list"]["limits"]["deny"]
        .as_array_mut()
        .unwrap()
        .push(json!({"action":"read","resource":"project/docs/no-rules/.gitignore"}));
    let find = json!({"path":"docs","pattern":"*.txt"});
    let grep = json!({"path":"docs","pattern":"fixture","literal":true});
    let found = invoke(&recursive, &launch, "fs.find", find.clone());
    assert_eq!(
        found["result"]["paths"],
        json!(["docs/fixture.txt", "docs/public/deep.txt"])
    );
    let captured = invoke(&recursive, &launch, "fs.grep_capture", grep.clone());
    let hits = captured["result"]["result"]["matches"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[1]["path"], "docs/public/deep.txt");
    assert_eq!(hits[1]["match"]["text"], "fixture text");
    let find_check = json!({"base":"docs","paths":["docs/public/deep.txt"]});
    let grep_check = json!({"base":"docs","sources":captured["result"]["sources"]});
    assert_eq!(
        invoke(
            &recursive,
            &launch,
            "fs.find_check_delivery",
            find_check.clone()
        )["result"]["checked"],
        true
    );
    assert_eq!(
        invoke(
            &recursive,
            &launch,
            "fs.grep_check_delivery",
            grep_check.clone()
        )["result"]["checked"],
        true
    );
    std::fs::write(
        docs.join("public/.gitignore"),
        "# initially no exclusions\n",
    )
    .unwrap();
    std::fs::write(docs.join("public/.editor-save"), "deep.txt\n").unwrap();
    std::fs::rename(
        docs.join("public/.editor-save"),
        docs.join("public/.gitignore"),
    )
    .unwrap();
    assert_eq!(
        invoke(&recursive, &launch, "fs.find_check_delivery", find_check)["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        invoke(&recursive, &launch, "fs.grep_check_delivery", grep_check)["error"]["code"],
        "permission_denied"
    );

    assert_eq!(
        invoke(
            &recursive,
            &launch,
            "fs.find",
            json!({"path":"docs/public","pattern":"*"})
        )["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        invoke(
            &recursive,
            &launch,
            "fs.find",
            json!({"path":"docs","pattern":"*","hidden":true})
        )["error"]["code"],
        "permission_denied"
    );
    assert_eq!(
        invoke(
            &recursive,
            &launch,
            "fs.grep_capture",
            json!({"path":"docs","pattern":"fixture","context":1})
        )["error"]["code"],
        "invalid_request"
    );
    assert_eq!(
        invoke(&recursive, &launch, "fs.list", json!({"path":"docs"}))["error"]["code"],
        "workspace_required"
    );
    let mut no_parent_rules = recursive.clone();
    no_parent_rules["secondary_list"]["limits"]["deny"]
        .as_array_mut()
        .unwrap()
        .push(json!({"action":"read","resource":"project/.gitignore"}));
    assert_eq!(
        invoke(&no_parent_rules, &launch, "fs.find", find)["error"]["code"],
        "ignore_policy_unavailable"
    );
    assert_eq!(
        invoke(&no_parent_rules, &launch, "fs.grep_capture", grep)["error"]["code"],
        "ignore_policy_unavailable"
    );

    let docs = cwd.join("docs");
    for (operation, proof) in [
        ("fs.find_check_delivery", json!({"base":"docs","paths":[]})),
        (
            "fs.grep_check_delivery",
            json!({"base":"docs","sources":[]}),
        ),
    ] {
        assert_eq!(
            invoke(&recursive, &launch, operation, proof.clone())["result"]["checked"],
            true
        );
        assert_eq!(
            invoke(&no_parent_rules, &launch, operation, proof)["error"]["code"],
            "ignore_policy_unavailable"
        );
    }
    let mut file_root = recursive.clone();
    file_root["secondary_list"]["directories"] = json!(["docs/fixture.txt"]);
    assert_eq!(
        invoke(
            &file_root,
            &launch,
            "fs.grep_capture",
            json!({"path":"docs/fixture.txt","pattern":"fixture"})
        )["error"]["code"],
        "invalid_request"
    );

    std::fs::set_permissions(&docs, std::fs::Permissions::from_mode(0o100)).unwrap();
    let revoked = std::fs::read_dir(&docs).is_err();
    if revoked {
        assert_eq!(
            invoke(&scope, "{}", "fs.find_check_delivery", proof)["error"]["code"],
            "discovery_failed"
        );
        assert_eq!(
            invoke(
                &scope,
                "{}",
                "fs.list_check_delivery",
                json!({"path":"docs","names":["fixture.txt"]})
            )["error"]["code"],
            "discovery_failed"
        );
    }
    std::fs::set_permissions(&docs, std::fs::Permissions::from_mode(0o700)).unwrap();
}

#[test]
fn ssh_policy_distinguishes_managed_review_from_ordinary_ask() {
    let rules = r#"{
        "rules": [{"action":"secret.ssh.command","resource":"fixture::allowed","effect":"allow"}],
        "force_ask":[{"action":"secret.ssh.command","resource":"fixture::managed","effect":"ask"}],
        "hard_deny":[{"action":"secret.ssh.command","resource":"fixture::denied","effect":"deny"}]
    }"#;
    assert_eq!(
        check(
            rules,
            "secret.ssh.command",
            json!(["fixture::managed", "fixture::allowed"])
        )["result"],
        json!({"effect":"ask","fresh_review":true})
    );
    assert_eq!(
        check(rules, "secret.ssh.command", json!(["fixture::ordinary"]))["result"],
        json!({"effect":"ask","fresh_review":false})
    );
    assert_eq!(
        check(
            rules,
            "secret.ssh.command",
            json!(["fixture::managed", "fixture::denied"])
        )["result"],
        json!({"effect":"deny"})
    );
}

#[test]
fn configured_limit_counts_only_the_active_profile_and_rejects_excess_at_load() {
    let allow = json!({"action":"status","resource":"backend","effect":"allow"});
    let mut policy = json!({
        "rules":vec![allow.clone();128],
        "profile":"main",
        "profiles":{"main":vec![allow.clone();128],"inactive":[allow.clone()]},
    });
    let status = json!({"id":"ok","version":1,"operation":"status"});
    assert_eq!(
        run_policy(&policy.to_string(), status.clone())["result"]["ready"],
        true
    );
    policy["session"] = json!([allow]);
    let failure = run_policy(&policy.to_string(), status);
    assert_eq!(failure["error"]["code"], "invalid_permission_policy");
    assert_eq!(
        failure["error"]["data"],
        json!({"active_rules":257,"limit":256})
    );
}

#[test]
fn delegated_alias_uses_canonical_denials_and_only_applicable_resource_patterns() {
    let unrelated = json!({"action":"read","resource":"x".repeat(1024),"effect":"deny"});
    let delegate = json!({"action":"delegate","resource":"*","effect":"ask"});
    let mut worker = vec![unrelated.clone(); 8];
    worker.push(delegate.clone());
    let policy = json!({
        "rules":vec![unrelated;8],
        "profile":"main","profiles":{"main":[delegate],"worker":worker}
    });
    for action in ["delegate", "subagent"] {
        for (resource, expected) in [("blocked".to_owned(), "deny"), ("a".repeat(1024), "ask")] {
            let answer = run_policy(
                &policy.to_string(),
                json!({
                    "id":"alias","version":1,"operation":"permissions.check",
                    "params":{"action":action,"resources":[resource],"secondary":{
                        "profile":"worker","deny":[{"action":"delegate","resource":"blocked"}]
                    }}
                }),
            );
            assert_eq!(answer["result"]["effect"], expected, "{answer}");
        }
    }
}

#[test]
fn secondary_terminal_requires_its_isolated_policy_path() {
    let rules = json!({
        "profile": "primary",
        "profiles": {
            "primary": [
                {"action":"terminal.exec","resource":"printf fixture","effect":"ask"},
                {"action":"terminal.observe","resource":"printf fixture","effect":"allow"}
            ],
            "reviewer": [
                {"action":"terminal.exec","resource":"*","effect":"deny"}
            ]
        },
        "hard_deny":[{"action":"terminal.exec","resource":"printf blocked","effect":"deny"}]
    });
    let call = |action: &str, resource: &str, context: Option<(&str, Value)>| {
        let mut params = json!({"action":action,"resources":[resource]});
        if let Some((key, limits)) = context {
            params[key] = limits;
        }
        run_policy(
            &rules.to_string(),
            json!({"id":"secondary-effects","version":1,"operation":"permissions.check","params":params}),
        )["result"]["effect"]
            .clone()
    };
    let cmd = "printf fixture";
    assert_eq!(call("terminal.exec", cmd, None), "deny");
    assert_eq!(
        call("terminal.exec", cmd, Some(("secondary", json!({})))),
        "ask"
    );
    assert_eq!(
        call("terminal.exec", cmd, Some(("primary_child", json!({})))),
        "deny"
    );
    assert_eq!(
        call(
            "terminal.exec",
            cmd,
            Some(("secondary", json!({"profile":"reviewer"})))
        ),
        "deny"
    );
    assert_eq!(
        call(
            "terminal.observe",
            cmd,
            Some((
                "secondary",
                json!({
                    "deny":[{"action":"terminal.observe","resource":"*"}]
                })
            ))
        ),
        "deny"
    );
}

#[test]
fn named_secondary_skill_is_exact_and_not_forwarded_to_child_primaries() {
    let rules = json!({
        "profile":"primary",
        "secondary_baseline":"project",
        "profiles":{
            "primary":[{"action":"skill","resource":"worksheet","effect":"allow"}],
            "project":[{"action":"skill","resource":"worksheet","effect":"ask"}],
            "worker":[{"action":"skill","resource":"worksheet","effect":"allow"}]
        }
    });
    let call = |resource: &str, context: &str, deny: Value| {
        let mut params = json!({"action":"skill","resources":[resource]});
        params[context] = json!({"profile":"worker","deny":deny});
        run_policy(
            &rules.to_string(),
            json!({"id":"skill","version":1,"operation":"permissions.check","params":params}),
        )["result"]["effect"]
            .clone()
    };
    assert_eq!(call("worksheet", "secondary", json!([])), "ask");
    assert_eq!(call("private", "secondary", json!([])), "deny");
    assert_eq!(call("worksheet", "primary_child", json!([])), "deny");
    assert_eq!(
        call(
            "worksheet",
            "secondary",
            json!([{"action":"skill","resource":"worksheet"}])
        ),
        "deny"
    );
}

#[test]
fn reviewed_web_scope_for_direct_secondaries_is_not_an_indirect_grant() {
    let rules = json!({
        "profile":"primary",
        "secondary_baseline":"project",
        "profiles":{
            "primary":[{"action":"web.*","resource":"*","effect":"allow"}],
            "project":[
                {"action":"web.fetch","resource":"https://example.org/","effect":"ask"},
                {"action":"web.search","resource":"public fixture query","effect":"ask"}
            ],
            "worker":[{"action":"web.*","resource":"*","effect":"allow"}]
        }
    });
    let call = |action: &str, resource: &str, context: &str| {
        let mut params = json!({"action":action,"resources":[resource]});
        params[context] = json!({"profile":"worker"});
        run_policy(
            &rules.to_string(),
            json!({"id":"web","version":1,"operation":"permissions.check","params":params}),
        )["result"]["effect"]
            .clone()
    };
    assert_eq!(
        call("web.fetch", "https://example.org/", "secondary"),
        "ask"
    );
    assert_eq!(
        call("web.search", "public fixture query", "secondary"),
        "ask"
    );
    assert_eq!(
        call("web.fetch", "https://example.net/", "secondary"),
        "deny"
    );
    assert_eq!(
        call("web.search", "public fixture query", "primary_child"),
        "deny"
    );
}

#[test]
fn secondary_code_has_an_exact_opt_in_and_no_pyramidal_grant() {
    let rules = json!({
        "profile":"primary",
        "secondary_baseline":"project",
        "profiles":{
            "primary":[{"action":"code.execute","resource":"*","effect":"allow"}],
            "project":[{"action":"code.execute","resource":"*","effect":"ask"}],
            "worker":[{"action":"code.execute","resource":"*","effect":"allow"}]
        }
    });
    let call = |scope: &str, resource: &str, deny: Value| {
        let mut params = json!({"action":"code.execute","resources":[resource]});
        params[scope] = json!({"profile":"worker","deny":deny});
        run_policy(
            &rules.to_string(),
            json!({"id":"code","version":1,"operation":"permissions.check","params":params}),
        )["result"]["effect"]
            .clone()
    };
    assert_eq!(call("secondary", "secondary", json!([])), "ask");
    assert_eq!(call("secondary", "background", json!([])), "deny");
    assert_eq!(call("primary_child", "secondary", json!([])), "deny");
    assert_eq!(
        call(
            "secondary",
            "secondary",
            json!([{"action":"code.execute","resource":"secondary"}])
        ),
        "deny"
    );
}

#[test]
fn mcp_resource_reads_require_child_policy_and_do_not_grant_tool_calls() {
    let resource = "manual:docs://manual/start";
    let rules = json!({
        "profile":"primary",
        "secondary_baseline":"project",
        "profiles":{
            "primary":[{"action":"mcp.call","resource":"*","effect":"allow"}],
            "project":[{"action":"mcp.resource.read","resource":resource,"effect":"ask"}],
            "worker":[{"action":"mcp.resource.read","resource":resource,"effect":"allow"}]
        }
    });
    let check = |scope: &str, action: &str, target: &str| {
        let mut params = json!({"action":action,"resources":[target]});
        params[scope] = json!({"profile":"worker","deny":[]});
        run_policy(
            &rules.to_string(),
            json!({"id":"mcp","version":1,"operation":"permissions.check","params":params}),
        )["result"]["effect"]
            .clone()
    };
    assert_eq!(check("secondary", "mcp.resource.read", resource), "ask");
    assert_eq!(
        check("primary_child", "mcp.resource.read", resource),
        "deny"
    );
    assert_eq!(check("secondary", "mcp.call", "mcp__manual__other"), "deny");
    assert_eq!(
        check(
            "secondary",
            "mcp.resource.read",
            "manual:docs://manual/other"
        ),
        "deny"
    );
}

#[test]
fn direct_and_pyramidal_delegation_reject_root_only_actions_and_saved_grants() {
    let here = std::env::current_dir().unwrap();
    let policy = json!({
        "profile":"primary",
        "profiles":{
            "primary":[{"action":"*","resource":"*","effect":"allow"},
                       {"action":"read","resource":"fixture.txt","effect":"ask"}],
            "worker":[{"action":"*","resource":"*","effect":"allow"}]
        },
        "saved":[{"project":here,"profile":"primary","action":"read","resource":"fixture.txt"}]
    });
    let check = |scope: Option<&str>, action: &str, resource: &str| {
        let mut params = json!({"action":action,"resources":[resource]});
        if let Some(scope) = scope {
            params[scope] = json!({"profile":"worker","deny":[]});
        }
        run_policy(
            &policy.to_string(),
            json!({"id":"isolated","version":1,"operation":"permissions.check","params":params}),
        )["result"]
            .clone()
    };
    assert_eq!(
        check(None, "read", "fixture.txt"),
        json!({"effect":"allow"})
    );
    assert_eq!(
        check(Some("secondary"), "view", "fixture.png")["effect"],
        "allow"
    );
    assert_eq!(
        check(Some("primary_child"), "view", "fixture.png")["effect"],
        "deny"
    );
    // Native MCP access on the primary does not project the same named
    // tool into either delegated policy surface, even under wildcard Allow.
    let native_tool = "mcp__manual__status";
    assert_eq!(check(None, "mcp.call", native_tool)["effect"], "allow");
    for scope in ["secondary", "primary_child"] {
        assert_eq!(
            check(Some(scope), "mcp.call", native_tool)["effect"],
            "deny"
        );
        assert_eq!(
            check(Some(scope), "read", "fixture.txt"),
            json!({"effect":"ask"})
        );
        for action in [
            "secret.probe",
            "secret.api",
            "secret.ssh",
            "secret.ssh.command",
            "secret.sudo",
            "knowledge.approve",
            "knowledge.cleanup",
            "mcp.call",
        ] {
            assert_eq!(
                check(Some(scope), action, "fixture")["effect"],
                "deny",
                "{scope}: {action}"
            );
        }
    }
}

#[test]
fn scoped_mcp_listing_checks_one_server_and_stays_out_of_pyramidal_routes() {
    let rules = json!({
        "profile":"primary",
        "secondary_baseline":"project",
        "profiles":{
            "primary":[{"action":"mcp.call","resource":"*","effect":"allow"}],
            "project":[{"action":"mcp.resource.list","resource":"manual","effect":"ask"}],
            "worker":[{"action":"mcp.resource.list","resource":"*","effect":"allow"}]
        }
    });
    let check = |scope: &str, resources: Value, deny: Value| {
        let mut params = json!({"action":"mcp.resource.list","resources":resources});
        params[scope] = json!({"profile":"worker","deny":deny});
        run_policy(
            &rules.to_string(),
            json!({"id":"list","version":1,"operation":"permissions.check","params":params}),
        )["result"]["effect"]
            .clone()
    };
    assert_eq!(check("secondary", json!(["manual"]), json!([])), "ask");
    assert_eq!(check("secondary", json!(["other"]), json!([])), "deny");
    assert_eq!(
        check("secondary", json!(["manual", "manual"]), json!([])),
        "deny"
    );
    assert_eq!(check("primary_child", json!(["manual"]), json!([])), "deny");
    assert_eq!(
        check(
            "secondary",
            json!(["manual"]),
            json!([{"action":"mcp.resource.list","resource":"manual"}])
        ),
        "deny"
    );
}
