use super::{Effect, Policy, Rule, actions::known_pattern, pattern::glob};
fn rule(resource: &str, effect: Effect) -> Rule {
    Rule {
        action: "read".into(),
        resource: resource.into(),
        effect,
    }
}

#[test]
fn matches_whole_values_with_scalar_wildcards() {
    assert!(glob("docs/*/?.md", "docs/a/é.md"));
    assert!(!glob("docs/*/?.md", "docs/a/xx.md"));
    assert!(!glob("docs/*", "other/docs/a"));
}

#[test]
fn layers_hard_denials_and_saved_fallback() {
    let policy = Policy {
        rules: vec![rule("*", Effect::Ask), rule("private/*", Effect::Deny)],
        hard_deny: vec![rule(".env", Effect::Deny)],
        ..Policy::default()
    };
    let session = [rule(".env", Effect::Allow)];
    let saved = [rule("*", Effect::Allow)];
    let check = |resources: &[&str], actor: Option<&[Rule]>, saved: &[Rule]| {
        policy.evaluate(
            "read",
            &resources.iter().map(|r| r.to_string()).collect::<Vec<_>>(),
            actor,
            &session,
            saved,
            Effect::Deny,
        )
    };
    assert_eq!(check(&["docs/a"], Some(&[]), &[]), Effect::Ask);
    assert_eq!(check(&["docs/a"], Some(&[]), &saved), Effect::Allow);
    assert_eq!(
        check(&["docs/a", "private/key"], Some(&[]), &saved),
        Effect::Deny
    );
    assert_eq!(check(&[".env"], Some(&[]), &saved), Effect::Deny);
    assert_eq!(check(&["docs/a"], None, &saved), Effect::Deny);
    assert_eq!(check(&[], Some(&[]), &saved), Effect::Deny);
    let profile = [rule("docs/*", Effect::Allow)];
    assert_eq!(check(&["docs/a"], Some(&profile), &[]), Effect::Allow);
}

#[test]
fn subagent_spelling_shares_delegation_priority_and_hard_denials() {
    let policy: Policy = serde_json::from_value(serde_json::json!({
        "hard_deny": [{ "action": "subagent", "resource": "blocked", "effect": "deny" }],
        "rules": [
            { "action": "subagent", "resource": "*", "effect": "ask" },
            { "action": "delegate", "resource": "closed", "effect": "deny" }
        ]
    }))
    .unwrap();
    assert!(known_pattern("subagent"));
    assert!(known_pattern("skill"));
    assert!(known_pattern("external_directory"));
    for (resource, expected) in [
        ("reviewer", Effect::Ask),
        ("blocked", Effect::Deny),
        ("closed", Effect::Deny),
    ] {
        assert_eq!(
            policy.evaluate("delegate", &[resource], Some(&[]), &[], &[], Effect::Deny),
            expected
        );
    }
}

#[test]
fn matching_budget_still_denies_excessive_applicable_work() {
    let policy = Policy::default();
    let actor = vec![rule(&"*".repeat(1024), Effect::Allow); 8];
    let resources = ["a".repeat(1024)];
    assert_eq!(
        policy.evaluate("read", &resources, Some(&actor), &[], &[], Effect::Allow),
        Effect::Deny
    );
    assert_eq!(
        policy.evaluate("status", &resources, Some(&actor), &[], &[], Effect::Allow),
        Effect::Allow
    );
    assert_eq!(
        policy.evaluate(
            "read",
            &resources,
            Some(&[rule("", Effect::Allow)]),
            &[],
            &[],
            Effect::Allow
        ),
        Effect::Deny
    );
}
