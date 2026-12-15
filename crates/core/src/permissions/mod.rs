//! Ordered permission rules. A policy decision is not an OS capability or a grant.
use serde::{Deserialize, Serialize};

mod local;
pub use local::LocalPolicy;

#[cfg(test)]
mod tests;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    Allow,
    Ask,
    Deny,
}

const ACTIONS: &[(&str, Effect)] = &[
    ("question", Effect::Allow),
    ("secret.probe", Effect::Ask),
    ("secret.sudo", Effect::Deny),
    ("secret.api", Effect::Deny),
    ("secret.ssh", Effect::Deny),
    ("secret.ssh.command", Effect::Ask),
    ("delegate", Effect::Ask),
    ("skill", Effect::Deny),
    ("external_directory", Effect::Deny),
    ("delegate.propose", Effect::Ask),
    ("delegate.review", Effect::Ask),
    ("delegate.check", Effect::Ask),
    ("status", Effect::Allow),
    ("patch.syntax", Effect::Allow),
    ("plan.read", Effect::Allow),
    ("plan.write", Effect::Allow),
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

fn known_pattern(pattern: &str) -> bool {
    !pattern.is_empty()
        && pattern.len() <= 128
        && ACTIONS
            .iter()
            .any(|(action, _)| matches_action(pattern, action))
}

// OpenCode's subagent spelling is an alias, not a second authority.
fn matches_action(pattern: &str, action: &str) -> bool {
    glob(pattern, action) || (action == "delegate" && glob(pattern, "subagent"))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    pub action: String,
    pub resources: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    pub secondary: Option<SecondaryLimits>,
}

// Optional by omission only; null must not remove a security restriction.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

const SECONDARY_ACTIONS: &[&str] = &[
    "delegate",
    "delegate.propose",
    "delegate.review",
    "delegate.check",
    "patch.syntax",
    "question",
    "read",
];

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecondaryLimits {
    #[serde(default, deserialize_with = "present")]
    pub profile: Option<String>,
    #[serde(default)]
    pub deny: Vec<SecondaryDenial>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecondaryDenial {
    pub action: String,
    pub resource: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub action: String,
    pub resource: String,
    pub effect: Effect,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    #[serde(default)]
    pub rules: Vec<Rule>,
    #[serde(default)]
    pub hard_deny: Vec<Rule>,
    #[serde(default)]
    pub force_ask: Vec<Rule>,
    #[serde(default)]
    pub no_save: Vec<Rule>,
}

impl Policy {
    pub fn valid(&self) -> bool {
        self.rules.len() + self.hard_deny.len() + self.force_ask.len() + self.no_save.len() <= 128
            && self
                .hard_deny
                .iter()
                .chain(&self.no_save)
                .all(|r| r.effect == Effect::Deny)
            && self.force_ask.iter().all(|r| r.effect == Effect::Ask)
            && self
                .rules
                .iter()
                .chain(&self.hard_deny)
                .chain(&self.force_ask)
                .chain(&self.no_save)
                .all(valid_rule)
    }

    /// Last match within the configured layers, followed by a stricter boundary.
    /// An unknown actor, malformed request, or empty resource set denies.
    /// Saved approvals, if supplied by a trusted host, only settle Ask.
    pub fn evaluate(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        actor_rules: Option<&[Rule]>,
        session_rules: &[Rule],
        saved: &[Rule],
        default: Effect,
    ) -> Effect {
        let Some(actor) = actor_rules.filter(|_| self.valid()) else {
            return Effect::Deny;
        };
        if action.is_empty()
            || action.len() > 128
            || action.chars().any(char::is_control)
            || resources.is_empty()
            || resources.len() > 128
            || resources
                .iter()
                .any(|r| r.as_ref().is_empty() || r.as_ref().len() > 16_384)
        {
            return Effect::Deny;
        }
        // Bound aggregate matcher work as well as individual values.
        let rules: Vec<_> = self
            .rules
            .iter()
            .chain(&self.hard_deny)
            .chain(&self.force_ask)
            .chain(&self.no_save)
            .chain(actor)
            .chain(session_rules)
            .chain(saved)
            .collect();
        let pattern_bytes: usize = rules
            .iter()
            .map(|r| r.resource.len() + r.action.len())
            .sum();
        let input_bytes: usize = resources
            .iter()
            .map(|r| r.as_ref().len() + action.len())
            .sum();
        if rules.len() > 256 || pattern_bytes.saturating_mul(input_bytes) > 8_000_000 {
            return Effect::Deny;
        }
        resources
            .iter()
            .map(|resource| {
                let matches = |rule: &Rule| {
                    matches_action(&rule.action, action) && glob(&rule.resource, resource.as_ref())
                };
                if self.hard_deny.iter().any(matches) {
                    return Effect::Deny;
                }
                let effect = self
                    .rules
                    .iter()
                    .chain(actor)
                    .chain(session_rules)
                    .rfind(|rule| matches(rule))
                    .map_or(default, |rule| rule.effect);
                if effect != Effect::Deny && self.force_ask.iter().any(matches) {
                    return Effect::Ask;
                }
                if effect == Effect::Ask
                    && !self.no_save.iter().any(matches)
                    && saved
                        .iter()
                        .any(|rule| rule.effect == Effect::Allow && matches(rule))
                {
                    Effect::Allow
                } else {
                    effect
                }
            })
            .max()
            .unwrap_or(Effect::Deny)
    }
}

fn valid_rule(rule: &Rule) -> bool {
    !rule.action.is_empty()
        && rule.action.len() <= 128
        && !rule.resource.is_empty()
        && rule.resource.len() <= 1024
        && !rule
            .action
            .chars()
            .chain(rule.resource.chars())
            .any(char::is_control)
}

// Whole-value glob over Unicode scalars; '*' matches any sequence, '?' one scalar.
// Linear space in the resource length and bounded inputs; no regex backtracking.
fn glob(pattern: &str, value: &str) -> bool {
    if !pattern.contains(['*', '?']) {
        return pattern == value;
    }
    if pattern == "*" {
        return true;
    }
    let input: Vec<char> = value.chars().collect();
    let mut row = vec![false; input.len() + 1];
    row[0] = true;
    for ch in pattern.chars() {
        if ch == '*' {
            for i in 1..row.len() {
                row[i] |= row[i - 1];
            }
        } else {
            for i in (1..row.len()).rev() {
                row[i] = row[i - 1] && (ch == '?' || ch == input[i - 1]);
            }
            row[0] = false;
        }
    }
    row[input.len()]
}
