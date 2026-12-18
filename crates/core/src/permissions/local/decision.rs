//! Resolve decisions for primary, delegated and reviewed requests.
use super::super::{
    Effect, SecondaryLimits,
    actions::{
        ACTIONS, SECONDARY_ACTIONS, matches_action, secondary_mcp_resource, secondary_mcp_server,
    },
    pattern::glob,
    rules::{MAX_ACTIVE_RULES, MAX_MATCH_WORK},
};
use super::{LocalPolicy, blocked};

fn canonical_action(action: &str) -> &str {
    if action == "subagent" {
        "delegate"
    } else {
        action
    }
}

impl LocalPolicy {
    pub fn effect(&self, action: &str, resources: &[impl AsRef<str>]) -> Effect {
        self.effect_with_saved(action, resources, true)
    }

    fn effect_with_saved(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        saved: bool,
    ) -> Effect {
        let action = canonical_action(action);
        let Some((_, baseline)) = ACTIONS.iter().find(|(name, _)| *name == action).copied() else {
            return Effect::Deny;
        };
        // The trusted-command interpreter has broad OS access. Do not imply
        // that matching command text enforces a named or resource-scoped policy.
        if action == "terminal.exec"
            && (self.profile.is_some()
                || self
                    .policy
                    .rules
                    .iter()
                    .chain(&self.policy.hard_deny)
                    .chain(&self.policy.force_ask)
                    .chain(&self.actor)
                    .chain(&self.session)
                    .any(|rule| {
                        (rule.effect == Effect::Deny
                            && [
                                "read",
                                "view",
                                "discover",
                                "external_directory",
                                "skill",
                                "patch.apply",
                                "web.fetch",
                                "web.search",
                                "terminal.exec",
                            ]
                            .into_iter()
                            .any(|name| glob(&rule.action, name)))
                            || (rule.effect == Effect::Ask
                                && ["read", "view", "discover", "external_directory", "skill"]
                                    .into_iter()
                                    .any(|name| glob(&rule.action, name)))
                    }))
        {
            return Effect::Deny;
        }
        self.evaluate(action, resources, baseline, saved)
    }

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

    // Called by the terminal backend only after binding its actual execution profile.
    pub fn reviewed_terminal_command(
        &self,
        command: &str,
        isolated: bool,
    ) -> Result<(), crate::Error> {
        let effect = if isolated {
            self.evaluate("terminal.exec", &[command], Effect::Ask, true)
        } else {
            self.effect("terminal.exec", &[command])
        };
        if effect == Effect::Deny {
            Err(blocked())
        } else {
            Ok(())
        }
    }

    /// A declaration is a hint, not an authorization. Scoped patterns may
    /// overlap in ways that only the actual resource can resolve.
    pub fn primary_catalogue(&self) -> serde_json::Value {
        let ordinary = || {
            self.policy
                .rules
                .iter()
                .chain(&self.actor)
                .chain(&self.session)
        };
        let universal = |resource: &str| resource.bytes().all(|c| c == b'*');
        let actions: Vec<_> =
            ACTIONS
                .iter()
                .filter_map(|&(action, baseline)| {
                    let fixed = match action {
                        "status" => Some(("backend", Effect::Allow)),
                        "patch.syntax" => Some(("patch", Effect::Allow)),
                        "plan.read" | "plan.write" => Some(("branch", Effect::Allow)),
                        "question" => Some(("operator", Effect::Ask)),
                        _ => None,
                    };
                    if let Some((resource, maximum)) = fixed {
                        return (self.effect(action, &[resource]) <= maximum).then_some(action);
                    }
                    if self.policy.hard_deny.iter().any(|rule| {
                        matches_action(&rule.action, action) && universal(&rule.resource)
                    }) {
                        return None;
                    }
                    let mut possible = self.profile.is_none() && baseline != Effect::Deny;
                    for rule in ordinary().filter(|rule| matches_action(&rule.action, action)) {
                        if universal(&rule.resource) {
                            possible = rule.effect != Effect::Deny;
                        } else if rule.effect != Effect::Deny {
                            possible = true;
                        }
                    }
                    possible.then_some(action)
                })
                .collect();
        serde_json::json!({"profile": self.profile, "actions": actions})
    }

    fn evaluate(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
        baseline: Effect,
        saved: bool,
    ) -> Effect {
        let effect = self.policy.evaluate_validated(
            action,
            resources,
            &self.actor,
            &self.session,
            if !saved || action == "secret.ssh.command" {
                &[]
            } else {
                &self.saved
            },
            if self.profile.is_some() {
                Effect::Deny
            } else {
                baseline
            },
        );
        if baseline == Effect::Ask && action != "secret.ssh.command" {
            effect.max(Effect::Ask)
        } else {
            effect
        }
    }

    /// No approval channel exists at this call site. Ask therefore fails closed.
    pub fn unprompted(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
    ) -> Result<(), crate::Error> {
        match self.effect(action, resources) {
            Effect::Allow => Ok(()),
            Effect::Deny => Err(blocked()),
            Effect::Ask => Err(crate::Error::new(
                "permission_required",
                "This operation has no approval channel under the configured policy.",
            )),
        }
    }

    /// Existing reviewed/explicitly trusted JSONL operation. Ask is never
    /// equivalent to a grant: the host must still obtain operator approval.
    pub fn reviewed(
        &self,
        action: &str,
        resources: &[impl AsRef<str>],
    ) -> Result<(), crate::Error> {
        if self.effect(action, resources) == Effect::Deny {
            Err(blocked())
        } else {
            Ok(())
        }
    }
}
