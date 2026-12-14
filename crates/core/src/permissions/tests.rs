use super::*;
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
