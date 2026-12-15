//! Trusted launcher configuration and resource authorization.

use super::{
    ACTIONS, Effect, Policy, Rule, SECONDARY_ACTIONS, SecondaryLimits, glob, known_pattern,
    matches_action, valid_rule,
};
use serde::Deserialize;

/// Trusted launcher configuration. Profile and session rules are never
/// selected or supplied by a JSONL operation.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct LaunchConfig {
    #[serde(default)]
    rules: Vec<Rule>,
    #[serde(default)]
    hard_deny: Vec<Rule>,
    #[serde(default)]
    force_ask: Vec<Rule>,
    #[serde(default)]
    no_save: Vec<Rule>,
    profile: Option<String>,
    #[serde(default)]
    profiles: std::collections::BTreeMap<String, Vec<Rule>>,
    #[serde(default)]
    session: Vec<Rule>,
    #[serde(default)]
    saved: Vec<SavedGrant>,
}

impl LaunchConfig {
    fn validate_actions(&self) -> Result<(), crate::Error> {
        let check = |layer: &str, index, pattern: &str| {
            if known_pattern(pattern) {
                return Ok(());
            }
            let mut error = crate::Error::new(
                "invalid_permission_policy",
                "A policy rule does not match any supported action.",
            );
            error.data = Some(serde_json::json!({ "layer": layer, "index": index }));
            Err(error)
        };
        for (layer, rules) in [
            ("rules", &self.rules),
            ("hard_deny", &self.hard_deny),
            ("force_ask", &self.force_ask),
            ("no_save", &self.no_save),
            ("session", &self.session),
        ] {
            for (index, rule) in rules.iter().enumerate() {
                check(layer, index, &rule.action)?;
            }
        }
        for (profile, rules) in &self.profiles {
            if !valid_profile(profile) {
                continue;
            }
            for (index, rule) in rules.iter().enumerate() {
                check(&format!("profiles.{profile}"), index, &rule.action)?;
            }
        }
        for (index, grant) in self.saved.iter().enumerate() {
            check("saved", index, &grant.action)?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedGrant {
    project: std::path::PathBuf,
    profile: String,
    action: String,
    resource: String,
}

pub struct LocalPolicy {
    policy: Policy,
    actor: Vec<Rule>,
    session: Vec<Rule>,
    saved: Vec<Rule>,
    profile: Option<String>,
    workspace_prefix: String,
    profiles: std::collections::BTreeMap<String, Vec<Rule>>,
}

impl LocalPolicy {
    pub fn load() -> Result<Self, crate::Error> {
        let invalid = || {
            crate::Error::new(
                "invalid_permission_policy",
                "Invalid local permission policy.",
            )
        };
        let config = match std::env::var("HARMONY_PERMISSION_RULES") {
            Ok(value) if value.len() <= 32 * 1024 => {
                serde_json::from_str::<LaunchConfig>(&value).map_err(|_| invalid())?
            }
            Err(std::env::VarError::NotPresent) => LaunchConfig::default(),
            _ => return Err(invalid()),
        };
        config.validate_actions()?;
        Self::from_launch(config).ok_or_else(invalid)
    }

    pub fn load_workspace(base: Option<&std::path::Path>) -> Result<Self, crate::Error> {
        let mut policy = Self::load()?;
        if std::env::var_os("HARMONY_PERMISSION_RULES").is_none() {
            return Ok(policy);
        }
        if let Some(root) = configured_root()? {
            let actual = match base {
                Some(path) => path.canonicalize(),
                None => std::env::current_dir(),
            }
            .map_err(|_| blocked())?;
            let relative = actual.strip_prefix(root).map_err(|_| blocked())?;
            policy.workspace_prefix = relative.to_str().ok_or_else(blocked)?.into();
        }
        Ok(policy)
    }

    /// The caller has opened and verified this root-relative workspace.
    /// A scoped discovery process has no interactive approval channel.
    pub fn load_scoped_workspace(relative: &std::path::Path) -> Result<Self, crate::Error> {
        if std::env::var_os("HARMONY_PERMISSION_RULES").is_none()
            || relative
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
        {
            return Err(blocked());
        }
        let mut policy = Self::load()?.without_saved();
        policy.workspace_prefix = relative.to_str().ok_or_else(blocked)?.into();
        Ok(policy)
    }

    /// Delegation is not a continuation of the primary's interactive approvals.
    pub fn without_saved(mut self) -> Self {
        self.saved.clear();
        self
    }

    pub fn profile_name(&self) -> Option<&str> {
        self.profile.as_deref()
    }

    pub fn is_named(&self) -> bool {
        self.profile.is_some()
    }

    pub fn has_named_profile(&self, name: &str) -> bool {
        self.is_named() && valid_profile(name) && self.profiles.contains_key(name)
    }

    fn from_launch(config: LaunchConfig) -> Option<Self> {
        let policy = Policy {
            rules: config.rules,
            hard_deny: config.hard_deny,
            force_ask: config.force_ask,
            no_save: config.no_save,
        };
        if !policy.valid()
            || config.profiles.len() > 32
            || config.session.len() > 128
            || config.saved.len() > 128
            || !config.session.iter().all(valid_rule)
            || config.profiles.iter().any(|(id, rules)| {
                !valid_profile(id) || rules.len() > 128 || !rules.iter().all(valid_rule)
            })
        {
            return None;
        }
        let actor = match &config.profile {
            Some(id) => config.profiles.get(id)?.clone(),
            None => Vec::new(),
        };
        let saved = if config.saved.is_empty() {
            Vec::new()
        } else {
            let cwd = std::env::current_dir().ok()?;
            let project = configured_root().ok()?.unwrap_or_else(|| cwd.clone());
            let within_project = cwd.starts_with(&project);
            let mut saved = Vec::new();
            for grant in config.saved {
                if !grant.project.is_absolute()
                    || !valid_profile(&grant.profile)
                    || !matches!(grant.action.as_str(), "question" | "read" | "discover")
                    || grant.resource.contains(['*', '?'])
                {
                    return None;
                }
                let rule = Rule {
                    action: grant.action,
                    resource: grant.resource,
                    effect: Effect::Allow,
                };
                if !valid_rule(&rule) {
                    return None;
                }
                if within_project
                    && config.profile.as_deref() == Some(&grant.profile)
                    && project == grant.project
                {
                    saved.push(rule);
                }
            }
            saved
        };
        Some(Self {
            policy,
            actor,
            session: config.session,
            saved,
            profile: config.profile,
            workspace_prefix: String::new(),
            profiles: config.profiles,
        })
    }

    pub fn effect(&self, action: &str, resources: &[impl AsRef<str>]) -> Effect {
        let action = if action == "subagent" {
            "delegate"
        } else {
            action
        };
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
        self.evaluate(action, resources, baseline)
    }

    /// Evaluate a delegated action without granting it or importing saved approvals.
    /// The optional worker profile is independent of the selected primary actor.
    pub fn secondary_effect(
        self,
        action: &str,
        resources: &[String],
        limits: &SecondaryLimits,
    ) -> Effect {
        if !self.is_named()
            || !SECONDARY_ACTIONS.contains(&action)
            || resources
                .iter()
                .any(|resource| resource.chars().any(char::is_control))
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
        let this = self.without_saved();
        let primary = this.effect(action, resources);
        if primary == Effect::Deny {
            return primary;
        }
        let profile = match &limits.profile {
            Some(name) => match this.profiles.get(name) {
                Some(rules) => Some(rules),
                None => return Effect::Deny,
            },
            None => None,
        };
        let pattern_bytes: usize = limits
            .deny
            .iter()
            .map(|rule| rule.resource.len())
            .chain(
                profile
                    .into_iter()
                    .flatten()
                    .map(|rule| rule.resource.len()),
            )
            .sum();
        let resource_bytes: usize = resources.iter().map(String::len).sum();
        if pattern_bytes.saturating_mul(resource_bytes) > 8_000_000 {
            return Effect::Deny;
        }
        resources.iter().fold(primary, |effect, resource| {
            if limits.deny.iter().any(|rule| {
                (rule.action == "*" || rule.action == action) && glob(&rule.resource, resource)
            }) {
                return Effect::Deny;
            }
            if let Some(rules) = profile {
                let restrictions = rules.iter().filter(|rule| {
                    matches_action(&rule.action, action) && glob(&rule.resource, resource)
                });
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
            self.evaluate("terminal.exec", &[command], Effect::Ask)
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

    fn evaluate(&self, action: &str, resources: &[impl AsRef<str>], baseline: Effect) -> Effect {
        let effect = self.policy.evaluate(
            action,
            resources,
            Some(&self.actor),
            &self.session,
            if action == "secret.ssh.command" {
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

    /// Report managed review requirements without changing the permission effect.
    pub fn requires_fresh_review(&self, action: &str, resources: &[impl AsRef<str>]) -> bool {
        self.policy.force_ask.iter().any(|rule| {
            matches_action(&rule.action, action)
                && resources
                    .iter()
                    .any(|resource| glob(&rule.resource, resource.as_ref()))
        })
    }

    pub fn protected_review(&self, action: &str, resources: &[impl AsRef<str>]) -> bool {
        self.requires_fresh_review(action, resources)
            || self.policy.no_save.iter().any(|rule| {
                matches_action(&rule.action, action)
                    && resources
                        .iter()
                        .any(|resource| glob(&rule.resource, resource.as_ref()))
            })
    }

    pub fn workspace_protected_review(&self, action: &str, path: &str) -> bool {
        let resource = self.project_path(path);
        self.protected_review(action, &[resource.as_ref()])
            || resource
                .match_indices('/')
                .any(|(offset, _)| self.protected_review(action, &[&resource[..offset]]))
    }

    /// A Pi host may remember an exact reviewed request, never a generic
    /// read/discover rule. This metadata does not authorize any operation.
    pub fn standing_scope(&self, action: &str, resource: &str) -> Option<serde_json::Value> {
        let profile = self.profile.as_deref()?;
        if !matches!(action, "read" | "discover" | "question")
            || self.effect(action, &[resource]) != Effect::Ask
            || self
                .policy
                .force_ask
                .iter()
                .chain(&self.policy.no_save)
                .any(|rule| glob(&rule.action, action) && glob(&rule.resource, resource))
        {
            return None;
        }

        let cwd = std::env::current_dir().ok()?;
        let project = configured_root().ok()?.unwrap_or_else(|| cwd.clone());
        if !cwd.starts_with(&project) {
            return None;
        }
        Some(serde_json::json!({ "project": project, "profile": profile }))
    }

    pub fn external_standing_scope(
        &self,
        project: &std::path::Path,
        root: &str,
        read_paths: &[&str],
    ) -> Option<serde_json::Value> {
        let profile = self.profile.as_deref()?;
        if self.protected_review("external_directory", &[root])
            || self.protected_review("read", read_paths)
        {
            return None;
        }
        Some(serde_json::json!({ "project": project, "profile": profile }))
    }

    pub fn workspace_standing_scope(&self, action: &str, path: &str) -> Option<serde_json::Value> {
        self.standing_scope(action, &self.project_path(path))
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

    /// Walk ancestors before the leaf: a denied directory is not a traversable
    /// path. Its name may otherwise appear as a discovery result.
    pub fn workspace_path(&self, action: &str, path: &str) -> Result<(), crate::Error> {
        let resource = self.project_path(path);
        for (offset, _) in resource.match_indices('/') {
            self.unprompted(action, &[&resource[..offset]])?;
        }
        self.unprompted(action, &[resource])
    }

    /// Only after the containing directory and all of its ancestors have passed
    /// the same policy, and only for a single name from that opened directory.
    pub fn workspace_child(&self, action: &str, path: &str) -> Result<(), crate::Error> {
        self.unprompted(action, &[self.project_path(path)])
    }

    /// Review only the leaf for one action. Traversing ancestors still needs Allow.
    pub fn workspace_leaf_effect(&self, action: &str, path: &str) -> Result<Effect, crate::Error> {
        let resource = self.project_path(path);
        for (offset, _) in resource.match_indices('/') {
            self.unprompted(action, &[&resource[..offset]])?;
        }
        match self.effect(action, &[resource]) {
            Effect::Deny => Err(blocked()),
            effect => Ok(effect),
        }
    }

    /// An exact file can be reviewed by the trusted host; directory traversal
    /// still requires an existing allow and cannot be widened by this review.
    pub fn read_review_effect(&self, path: &str, visual: bool) -> Result<Effect, crate::Error> {
        let resource = self.project_path(path);
        for (offset, _) in resource.match_indices('/') {
            self.unprompted("read", &[&resource[..offset]])?;
            if visual {
                self.unprompted("view", &[&resource[..offset]])?;
            }
        }
        let mut effect = self.effect("read", &[&resource]);
        if visual {
            effect = effect.max(self.effect("view", &[resource]));
        }
        if effect == Effect::Deny {
            Err(blocked())
        } else {
            Ok(effect)
        }
    }

    pub fn reviewed_paths(&self, action: &str, paths: &[&str]) -> Result<(), crate::Error> {
        let mut resources = std::collections::BTreeSet::new();
        for path in paths {
            let path = self.project_path(path);
            for (offset, _) in path.match_indices('/') {
                resources.insert(path[..offset].to_owned());
            }
            resources.insert(path.into_owned());
        }
        self.reviewed(action, &resources.into_iter().collect::<Vec<_>>())
    }

    fn project_path<'a>(&self, path: &'a str) -> std::borrow::Cow<'a, str> {
        if self.workspace_prefix.is_empty() {
            path.into()
        } else if path == "." {
            self.workspace_prefix.clone().into()
        } else {
            format!("{}/{path}", self.workspace_prefix).into()
        }
    }
}

fn configured_root() -> Result<Option<std::path::PathBuf>, crate::Error> {
    let Some(root) = std::env::var_os("HARMONY_READ_ROOT").map(std::path::PathBuf::from) else {
        return Ok(None);
    };
    if !root.is_absolute() {
        return Err(blocked());
    }
    root.canonicalize().map(Some).map_err(|_| blocked())
}

fn valid_profile(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 48
        && id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, b'-' | b'_'))
}

fn blocked() -> crate::Error {
    crate::Error::new(
        "permission_denied",
        "Operation blocked by the local permission policy.",
    )
}
