//! Built-in actions, defaults, aliases, and the delegated action boundary.
use super::{Effect, pattern::glob};

pub(super) const ACTIONS: &[(&str, Effect)] = &[
    ("question", Effect::Allow),
    ("secret.probe", Effect::Ask),
    ("secret.sudo", Effect::Deny),
    ("secret.api", Effect::Deny),
    ("secret.ssh", Effect::Deny),
    ("secret.ssh.command", Effect::Ask),
    ("delegate", Effect::Ask),
    ("skill", Effect::Deny),
    ("mcp.call", Effect::Deny),
    ("mcp.resource.read", Effect::Deny),
    ("mcp.resource.list", Effect::Deny),
    ("external_directory", Effect::Deny),
    ("delegate.propose", Effect::Ask),
    ("delegate.review", Effect::Ask),
    ("delegate.check", Effect::Ask),
    ("status", Effect::Allow),
    ("patch.syntax", Effect::Allow),
    ("code.execute", Effect::Deny),
    ("plan.read", Effect::Allow),
    ("plan.write", Effect::Allow),
    ("knowledge.read", Effect::Deny),
    ("knowledge.write", Effect::Deny),
    ("knowledge.approve", Effect::Deny),
    ("knowledge.cleanup", Effect::Deny),
    ("read", Effect::Allow),
    ("view", Effect::Allow),
    ("discover", Effect::Allow),
    ("terminal.observe", Effect::Allow),
    ("terminal.cancel", Effect::Allow),
    ("terminal.exec", Effect::Ask),
    ("terminal.input", Effect::Ask),
    ("patch.apply", Effect::Ask),
    ("web.fetch", Effect::Ask),
    ("web.search", Effect::Ask),
];

pub(super) fn known_pattern(pattern: &str) -> bool {
    !pattern.is_empty()
        && pattern.len() <= 128
        && ACTIONS
            .iter()
            .any(|(action, _)| matches_action(pattern, action))
}

// OpenCode's subagent spelling is an alias, not a second authority.
pub(super) fn matches_action(pattern: &str, action: &str) -> bool {
    glob(pattern, action) || (action == "delegate" && glob(pattern, "subagent"))
}

pub(super) fn secondary_mcp_server(server: &str) -> bool {
    !server.is_empty()
        && server.len() <= 32
        && server.as_bytes()[0].is_ascii_lowercase()
        && server.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

/// Exact resource keys for the dedicated secondary MCP text reader.
pub(super) fn secondary_mcp_resource(key: &str) -> bool {
    let Some((server, uri)) = key.split_once(':') else {
        return false;
    };
    let Some(uri_path) = uri.strip_prefix("docs://") else {
        return false;
    };
    let Some((authority, path)) = uri_path.split_once('/') else {
        return false;
    };
    let id_byte = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    secondary_mcp_server(server)
        && uri.len() <= 384
        && !authority.is_empty()
        && authority.bytes().all(id_byte)
        && path.split('/').all(|component| {
            !matches!(component, "" | "." | "..")
                && component.bytes().all(|byte| id_byte(byte) || byte == b'.')
        })
}

pub(super) const SECONDARY_ACTIONS: &[&str] = &[
    "delegate",
    "delegate.propose",
    "delegate.review",
    "delegate.check",
    "patch.syntax",
    "code.execute",
    "mcp.resource.read",
    "mcp.resource.list",
    "skill",
    "web.fetch",
    "web.search",
    "patch.apply",
    "terminal.exec",
    "terminal.observe",
    "question",
    "read",
    "view",
    "discover",
    "knowledge.read",
    "knowledge.write",
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn secondary_mcp_keys_have_an_exact_server_and_document() {
        assert!(secondary_mcp_resource("manual:docs://Manual/v1/start.txt"));
        for key in [
            "manual:docs://Manual",
            "manual:docs://Manual/",
            "manual:docs://Manual/v1/start.txt?lang=en",
            "manual:docs://Manual/v1/*",
            "manual:docs://Manual/v1/../start.txt",
            "Manual:docs://Manual/v1/start.txt",
            "manual:other:docs://Manual/v1/start.txt",
        ] {
            assert!(!secondary_mcp_resource(key), "{key}");
        }
    }

    #[test]
    fn canonical_actions_are_unique_and_cover_delegated_actions() {
        let names: BTreeSet<_> = ACTIONS.iter().map(|(action, _)| *action).collect();
        assert_eq!(names.len(), ACTIONS.len());
        assert!(
            SECONDARY_ACTIONS
                .iter()
                .all(|action| names.contains(action))
        );
        assert!(!names.contains("subagent"));
        assert!(known_pattern("subagent"));
    }
}
