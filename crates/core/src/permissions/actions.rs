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

pub(super) const SECONDARY_ACTIONS: &[&str] = &[
    "delegate",
    "delegate.propose",
    "delegate.review",
    "delegate.check",
    "patch.syntax",
    "code.execute",
    "skill",
    "web.fetch",
    "web.search",
    "patch.apply",
    "terminal.exec",
    "terminal.observe",
    "question",
    "read",
    "discover",
    "knowledge.read",
    "knowledge.write",
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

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
