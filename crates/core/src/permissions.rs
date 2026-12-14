//! Ordered permission rules. A policy decision is not an OS capability or a grant.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    Allow,
    Ask,
    Deny,
}

const ACTIONS: &[(&str, Effect)] = &[
    ("question", Effect::Allow),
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
        && ACTIONS.iter().any(|(action, _)| glob(pattern, action))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    pub action: String,
    pub resources: Vec<String>,
}

#[derive(Debug, Deserialize)]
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
                    glob(&rule.action, action) && glob(&rule.resource, resource.as_ref())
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
    named: bool,
    workspace_prefix: String,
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

    fn from_launch(mut config: LaunchConfig) -> Option<Self> {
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
            Some(id) => config.profiles.remove(id)?,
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
            named: config.profile.is_some(),
            workspace_prefix: String::new(),
        })
    }

    pub fn effect(&self, action: &str, resources: &[impl AsRef<str>]) -> Effect {
        let Some((_, baseline)) = ACTIONS.iter().find(|(name, _)| *name == action).copied() else {
            return Effect::Deny;
        };
        // The trusted-command interpreter has broad OS access. Do not imply
        // that matching command text enforces a named or resource-scoped policy.
        if action == "terminal.exec"
            && (self.named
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
                                "patch.apply",
                                "web.fetch",
                                "web.search",
                                "terminal.exec",
                            ]
                            .into_iter()
                            .any(|name| glob(&rule.action, name)))
                            || (rule.effect == Effect::Ask
                                && ["read", "view", "discover"]
                                    .into_iter()
                                    .any(|name| glob(&rule.action, name)))
                    }))
        {
            return Effect::Deny;
        }
        let effect = self.policy.evaluate(
            action,
            resources,
            Some(&self.actor),
            &self.session,
            &self.saved,
            if self.named { Effect::Deny } else { baseline },
        );
        if baseline == Effect::Ask {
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

#[cfg(test)]
mod tests {
    use super::*;
    fn rule(resource: &str, effect: Effect) -> Rule {
        Rule {
            action: "read".into(),
            resource: resource.into(),
            effect,
        }
    }

    #[test]
    fn matches_whole_values_with_scalar_wildcards() {
        assert!(glob("docs/*/?.md", "docs/a/é.md"));
        assert!(!glob("docs/*/?.md", "docs/a/xx.md"));
        assert!(!glob("docs/*", "other/docs/a"));
    }

    #[test]
    fn layers_hard_denials_and_saved_fallback() {
        let policy = Policy {
            rules: vec![rule("*", Effect::Ask), rule("private/*", Effect::Deny)],
            hard_deny: vec![rule(".env", Effect::Deny)],
            ..Policy::default()
        };
        let session = [rule(".env", Effect::Allow)];
        let saved = [rule("*", Effect::Allow)];
        let check = |resources: &[&str], actor: Option<&[Rule]>, saved: &[Rule]| {
            policy.evaluate(
                "read",
                &resources.iter().map(|r| r.to_string()).collect::<Vec<_>>(),
                actor,
                &session,
                saved,
                Effect::Deny,
            )
        };
        assert_eq!(check(&["docs/a"], Some(&[]), &[]), Effect::Ask);
        assert_eq!(check(&["docs/a"], Some(&[]), &saved), Effect::Allow);
        assert_eq!(
            check(&["docs/a", "private/key"], Some(&[]), &saved),
            Effect::Deny
        );
        assert_eq!(check(&[".env"], Some(&[]), &saved), Effect::Deny);
        assert_eq!(check(&["docs/a"], None, &saved), Effect::Deny);
        assert_eq!(check(&[], Some(&[]), &saved), Effect::Deny);
        let profile = [rule("docs/*", Effect::Allow)];
        assert_eq!(check(&["docs/a"], Some(&profile), &[]), Effect::Allow);
    }
}
