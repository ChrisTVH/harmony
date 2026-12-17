//! Trusted launcher inputs, profile loading and saved-grant binding.
use super::super::{
    Effect, Policy, Rule,
    actions::known_pattern,
    rules::{MAX_ACTIVE_RULES, valid_rule},
};
use super::{LocalPolicy, blocked};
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
    secondary_baseline: Option<String>,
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

impl LocalPolicy {
    pub fn load() -> Result<Self, crate::Error> {
        let invalid = || {
            crate::Error::new(
                "invalid_permission_policy",
                "Invalid local permission policy.",
            )
        };
        let mut config = match std::env::var("HARMONY_PERMISSION_RULES") {
            Ok(value) if value.len() <= 32 * 1024 => {
                serde_json::from_str::<LaunchConfig>(&value).map_err(|_| invalid())?
            }
            Err(std::env::VarError::NotPresent) => LaunchConfig::default(),
            _ => return Err(invalid()),
        };
        // The bundled launcher sets this only for its stock profile. Keep
        // the serialized profile stable so existing Pi sessions can resume.
        // Insert a fallback, not an override: explicit policy still wins.
        if std::env::var("HARMONY_MCP_DEFAULT").as_deref() == Ok("1")
            && config.profile.as_deref() == Some("harmony")
            && let Some(rules) = config.profiles.get_mut("harmony")
        {
            rules.insert(
                0,
                Rule {
                    action: "mcp.call".into(),
                    resource: "*".into(),
                    effect: Effect::Allow,
                },
            );
        }
        config.validate_actions()?;
        let policy = Self::from_launch(config).ok_or_else(invalid)?;
        let count = policy.policy.rule_count()
            + policy.actor.len()
            + policy.session.len()
            + policy.saved.len();
        if count > MAX_ACTIVE_RULES {
            let mut error = crate::Error::new(
                "invalid_permission_policy",
                "Too many active permission rules across the selected layers.",
            );
            error.data = Some(serde_json::json!({"active_rules":count,"limit":MAX_ACTIVE_RULES}));
            return Err(error);
        }
        Ok(policy)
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

    fn from_launch(config: LaunchConfig) -> Option<Self> {
        let policy = Policy {
            rules: config.rules,
            hard_deny: config.hard_deny,
            force_ask: config.force_ask,
            no_save: config.no_save,
        };
        if !policy.valid()
            || config.secondary_baseline.as_ref().is_some_and(|baseline| {
                config.profile.is_none()
                    || !valid_profile(baseline)
                    || config
                        .profiles
                        .get(baseline)
                        .is_none_or(|rules| policy.rule_count() + rules.len() > MAX_ACTIVE_RULES)
            })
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
            secondary_baseline: config.secondary_baseline,
            workspace_prefix: String::new(),
            profiles: config.profiles,
        })
    }
}

pub(super) fn configured_root() -> Result<Option<std::path::PathBuf>, crate::Error> {
    let Some(root) = std::env::var_os("HARMONY_READ_ROOT").map(std::path::PathBuf::from) else {
        return Ok(None);
    };
    if !root.is_absolute() {
        return Err(blocked());
    }
    root.canonicalize().map(Some).map_err(|_| blocked())
}

pub(super) fn valid_profile(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 48
        && id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, b'-' | b'_'))
}
