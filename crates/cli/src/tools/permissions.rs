//! Read-only permission queries for the launcher client.
use harmony_core::Error;
use serde_json::{Value, json};
pub(super) fn check(params: Option<Value>) -> Result<Value, Error> {
    use harmony_core::permissions::{Check, LocalPolicy};
    let input: Check = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Invalid permission check."))?;
    let policy = LocalPolicy::load()?;
    if let Some(limits) = input.secondary {
        return Ok(
            json!({ "effect": policy.secondary_effect(&input.action, &input.resources, &limits) }),
        );
    }
    let effect = policy.effect(&input.action, &input.resources);
    if input.action == "secret.ssh.command" && effect == harmony_core::permissions::Effect::Ask {
        return Ok(
            json!({"effect": effect, "fresh_review": policy.requires_fresh_review(&input.action, &input.resources)}),
        );
    }
    if matches!(
        input.action.as_str(),
        "secret.ssh" | "secret.api" | "web.fetch" | "web.search" | "terminal.input"
    ) && effect != harmony_core::permissions::Effect::Deny
    {
        return Ok(
            json!({"effect": effect, "fresh_review": policy.protected_review(&input.action, &input.resources)}),
        );
    }
    if input.action == "question"
        && input.resources == ["operator"]
        && let Some(standing) = policy.standing_scope("question", "operator")
    {
        return Ok(json!({"effect": effect, "standing": standing}));
    }
    Ok(json!({"effect": effect}))
}

pub(super) fn profile_exists(params: Option<Value>) -> Result<Value, Error> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        profile: String,
    }

    let input: Input = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Expected one named permission profile."))?;
    let policy = harmony_core::permissions::LocalPolicy::load()?;
    Ok(json!({ "exists": policy.has_named_profile(&input.profile) }))
}
