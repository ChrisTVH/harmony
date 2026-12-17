//! Read-only permission queries for the launcher client.
use harmony_core::Error;
use serde_json::{Value, json};
pub(super) fn check(params: Option<Value>) -> Result<Value, Error> {
    use harmony_core::permissions::{Check, LocalPolicy};
    let input: Check = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Invalid permission check."))?;
    if input.secondary.is_some() && input.primary_child.is_some() {
        return Err(Error::new(
            "invalid_request",
            "Choose only one delegated permission scope.",
        ));
    }
    let policy = LocalPolicy::load()?;
    if let Some(limits) = input.primary_child {
        return Ok(
            json!({ "effect": policy.primary_child_effect(&input.action, &input.resources, &limits) }),
        );
    }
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

/// Return name-scoped MCP decisions for declarations. This query never grants
/// a call; the Pi tool hook rechecks the exact name immediately before use.
pub(super) fn primary(params: Option<Value>) -> Result<Value, Error> {
    use harmony_core::permissions::{Effect, LocalPolicy};

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        mcp_tools: Vec<String>,
    }

    let policy = LocalPolicy::load()?.without_saved();
    let Some(params) = params else {
        return Ok(policy.primary_catalogue());
    };
    let invalid = || {
        Error::new(
            "invalid_request",
            "Expected a bounded list of exact MCP tool names.",
        )
    };
    let input: Input = serde_json::from_value(params).map_err(|_| invalid())?;
    if input.mcp_tools.len() > 128
        || input.mcp_tools.iter().any(|name| {
            name.len() > 128
                || !name
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-'))
                || !(name.starts_with("mcp__")
                    || matches!(
                        name.as_str(),
                        "list_mcp_resources" | "list_mcp_resource_templates" | "read_mcp_resource"
                    ))
        })
    {
        return Err(invalid());
    }
    let allowed: Vec<_> = input
        .mcp_tools
        .into_iter()
        .filter(|name| policy.is_named() && policy.effect("mcp.call", &[name]) == Effect::Allow)
        .collect();
    Ok(json!({ "mcp_allowed": allowed }))
}
