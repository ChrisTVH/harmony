//! Resolve decisions for primary, delegated and reviewed requests.
use super::super::{
    Effect,
    actions::{ACTIONS, matches_action},
    pattern::glob,
};
use super::{LocalPolicy, blocked};

pub(super) fn canonical_action(action: &str) -> &str {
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

    pub(super) fn effect_with_saved(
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

    pub(super) fn evaluate(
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
