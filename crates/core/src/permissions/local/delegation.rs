//! Secondary and child-primary policy ceilings; saved approvals never enter here.
use super::super::{
    Effect, SecondaryLimits,
    actions::{SECONDARY_ACTIONS, matches_action, secondary_mcp_resource, secondary_mcp_server},
    pattern::glob,
    rules::{MAX_ACTIVE_RULES, MAX_MATCH_WORK},
};
use super::{LocalPolicy, decision::canonical_action};

impl LocalPolicy {
    /// Evaluate a delegated action without granting it or importing saved approvals.
    /// The optional worker profile is independent of the selected primary actor.
    pub fn secondary_effect(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        limits: &SecondaryLimits,
    ) -> Effect {
        self.delegated_effect(action, resources, limits, true)
    }

    /// Pyramidal child-primary workflows keep the existing parent ceiling.
    pub fn primary_child_effect(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        limits: &SecondaryLimits,
    ) -> Effect {
        self.delegated_effect(action, resources, limits, false)
    }

    fn delegated_effect(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        limits: &SecondaryLimits,
        allow_separate_baseline: bool,
    ) -> Effect {
        let action = canonical_action(action);
        if !self.is_named()
            || (!allow_separate_baseline
                && matches!(
                    action,
                    "mcp.resource.read"
                        | "mcp.resource.list"
                        | "code.execute"
                        | "view"
                        | "skill"
                        | "web.fetch"
                        | "web.search"
                        | "patch.apply"
                        | "terminal.exec"
                        | "terminal.observe"
                ))
            || (action == "code.execute"
                && (resources.len() != 1 || resources[0].as_ref() != "secondary"))
            || (action == "mcp.resource.read"
                && (resources.len() != 1 || !secondary_mcp_resource(resources[0].as_ref())))
            || (action == "mcp.resource.list"
                && (resources.len() != 1 || !secondary_mcp_server(resources[0].as_ref())))
            || !SECONDARY_ACTIONS.contains(&action)
            || resources
                .iter()
                .any(|resource| resource.as_ref().chars().any(char::is_control))
            || limits.deny.len() > 16
            || limits.deny.iter().any(|rule| {
                !(rule.action == "*" || SECONDARY_ACTIONS.contains(&rule.action.as_str()))
                    || rule.resource.is_empty()
                    || rule.resource.len() > 512
                    || rule.resource.chars().any(char::is_control)
            })
        {
            return Effect::Deny;
        }
        // The parent still authorizes dispatch and delegation modes. An
        // explicitly selected workspace baseline governs the worker's own
        // effects without importing the parent's actor or session overrides.
        // Unmodified launch configurations keep their original boundary.
        let separate = allow_separate_baseline
            && !matches!(
                action,
                "delegate" | "delegate.propose" | "delegate.review" | "delegate.check"
            );
        let (ceiling, applied_rules) = if let Some(name) =
            self.secondary_baseline.as_ref().filter(|_| separate)
        {
            let Some(baseline) = self.profiles.get(name) else {
                return Effect::Deny;
            };
            (
                self.policy
                    .evaluate_validated(action, resources, baseline, &[], &[], Effect::Deny),
                baseline.len(),
            )
        } else {
            (
                if action == "terminal.exec" {
                    // Only the opted-in isolated secondary route uses this
                    // decision. The normal named-profile shell remains denied.
                    self.evaluate(action, resources, Effect::Ask, false)
                } else {
                    self.effect_with_saved(action, resources, false)
                },
                self.actor.len() + self.session.len(),
            )
        };
        if ceiling == Effect::Deny {
            return ceiling;
        }
        let profile = match &limits.profile {
            Some(name) => match self.profiles.get(name) {
                Some(rules)
                    if self.policy.rule_count()
                        + applied_rules
                        + rules.len()
                        + limits.deny.len()
                        <= MAX_ACTIVE_RULES =>
                {
                    Some(
                        rules
                            .iter()
                            .filter(|rule| matches_action(&rule.action, action))
                            .collect::<Vec<_>>(),
                    )
                }
                Some(_) => return Effect::Deny,
                None => return Effect::Deny,
            },
            None => None,
        };
        if self.policy.rule_count() + applied_rules + limits.deny.len() > MAX_ACTIVE_RULES {
            return Effect::Deny;
        }
        let pattern_bytes: usize = limits
            .deny
            .iter()
            .filter(|rule| rule.action == "*" || rule.action == action)
            .map(|rule| rule.resource.len())
            .chain(profile.iter().flatten().map(|rule| rule.resource.len()))
            .sum();
        let resource_bytes: usize = resources.iter().map(|item| item.as_ref().len()).sum();
        if pattern_bytes.saturating_mul(resource_bytes) > MAX_MATCH_WORK {
            return Effect::Deny;
        }
        resources.iter().fold(ceiling, |effect, resource| {
            let resource = resource.as_ref();
            if limits.deny.iter().any(|rule| {
                (rule.action == "*" || rule.action == action) && glob(&rule.resource, resource)
            }) {
                return Effect::Deny;
            }
            if let Some(rules) = &profile {
                let restrictions = rules.iter().filter(|rule| glob(&rule.resource, resource));
                return effect.max(
                    restrictions
                        .map(|rule| rule.effect)
                        .max()
                        .unwrap_or(Effect::Deny),
                );
            }
            effect
        })
    }
}
