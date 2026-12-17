//! Evaluate rule layers without consulting the launcher or filesystem.
use super::{Effect, actions::matches_action, pattern::glob};
use serde::Deserialize;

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

pub(super) const MAX_ACTIVE_RULES: usize = 256;
pub(super) const MAX_MATCH_WORK: usize = 8_000_000;

impl Policy {
    pub(super) fn rule_count(&self) -> usize {
        self.rules.len() + self.hard_deny.len() + self.force_ask.len() + self.no_save.len()
    }

    pub fn valid(&self) -> bool {
        self.rule_count() <= 128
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
        if self.rule_count() + actor.len() + session_rules.len() + saved.len() > MAX_ACTIVE_RULES
            || !actor
                .iter()
                .chain(session_rules)
                .chain(saved)
                .all(valid_rule)
        {
            return Effect::Deny;
        }
        self.evaluate_validated(action, resources, actor, session_rules, saved, default)
    }

    /// LocalPolicy validates its immutable layers once at load. Check the
    /// concrete request and matcher budget afresh for every evaluation.
    pub(super) fn evaluate_validated(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        actor: &[Rule],
        session_rules: &[Rule],
        saved: &[Rule],
        default: Effect,
    ) -> Effect {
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
        // Match each action pattern once. Unrelated rules never run a resource glob.
        let applicable = |rule: &&Rule| matches_action(&rule.action, action);
        let ordinary: Vec<_> = self
            .rules
            .iter()
            .chain(actor)
            .chain(session_rules)
            .filter(applicable)
            .collect();
        let hard_deny: Vec<_> = self.hard_deny.iter().filter(applicable).collect();
        let force_ask: Vec<_> = self.force_ask.iter().filter(applicable).collect();
        let no_save: Vec<_> = self.no_save.iter().filter(applicable).collect();
        let saved: Vec<_> = saved.iter().filter(applicable).collect();
        let pattern_bytes: usize = ordinary
            .iter()
            .chain(&hard_deny)
            .chain(&force_ask)
            .chain(&no_save)
            .chain(&saved)
            .map(|r| r.resource.len())
            .sum();
        let input_bytes: usize = resources.iter().map(|r| r.as_ref().len()).sum();
        if pattern_bytes.saturating_mul(input_bytes) > MAX_MATCH_WORK {
            return Effect::Deny;
        }
        resources
            .iter()
            .map(|resource| {
                let matches = |rule: &&Rule| glob(&rule.resource, resource.as_ref());
                if hard_deny.iter().any(matches) {
                    return Effect::Deny;
                }
                let effect = ordinary
                    .iter()
                    .rfind(|rule| matches(rule))
                    .map_or(default, |rule| rule.effect);
                if effect != Effect::Deny && force_ask.iter().any(matches) {
                    return Effect::Ask;
                }
                if effect == Effect::Ask
                    && !no_save.iter().any(matches)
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

pub(super) fn valid_rule(rule: &Rule) -> bool {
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
