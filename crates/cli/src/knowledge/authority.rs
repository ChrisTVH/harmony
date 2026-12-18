//! Launcher attestation and live authorization for a Knowledge request.
use harmony_core::{
    Error,
    knowledge::{ProjectActor, ProjectOperation},
    permissions::{Effect, LocalPolicy, SecondaryLimits},
};
use harmony_storage::{Key, Revision};
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;

pub(super) fn denied() -> Error {
    Error::new(
        "knowledge_denied",
        "The project or Knowledge permission could not be verified.",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Delegated {
    agent: String,
    limits: SecondaryLimits,
    ancestor: Option<SecondaryLimits>,
    branch_role: Option<BranchRole>,
    read: Vec<String>,
    write: Vec<String>,
    #[serde(default)]
    revisions: Vec<Guard>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum BranchRole {
    Child,
    Secondary,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Guard {
    resource: String,
    revision: String,
}

pub(super) fn exact_resource(resource: &str) -> bool {
    let Some((family, id)) = resource.split_once(':') else {
        return false;
    };
    matches!(family, "note" | "task" | "plan")
        && (1..=40).contains(&id.len())
        && id.as_bytes()[0] != b'-'
        && id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
}

impl Delegated {
    fn valid(&self) -> bool {
        let pyramidal = self.agent.strip_prefix("pyr_");
        let branch_matches = match self.branch_role {
            Some(BranchRole::Child) => {
                pyramidal.is_some() && self.limits.profile.is_some() && self.ancestor.is_none()
            }
            Some(BranchRole::Secondary) => {
                pyramidal.is_some()
                    && self.limits.profile.is_some()
                    && self
                        .ancestor
                        .as_ref()
                        .is_some_and(|limits| limits.profile.is_some())
            }
            None => pyramidal.is_none() && self.ancestor.is_none(),
        };
        branch_matches
            && pyramidal.is_none_or(|id| {
                id.len() == 48
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
            && !self.read.is_empty()
            && self.read.len() <= 8
            && self.write.len() <= 8
            && self.read.iter().enumerate().all(|(index, resource)| {
                exact_resource(resource) && !self.read[..index].contains(resource)
            })
            && self.write.iter().enumerate().all(|(index, resource)| {
                self.read.contains(resource) && !self.write[..index].contains(resource)
            })
    }

    fn write_guards(&self) -> Result<Vec<(Key, Revision)>, Error> {
        if self.revisions.len() > 8 || (!self.revisions.is_empty() && self.write.is_empty()) {
            return Err(denied());
        }
        let mut guards = Vec::new();
        for guard in &self.revisions {
            if !self.read.contains(&guard.resource) || !exact_resource(&guard.resource) {
                return Err(denied());
            }
            let key = Key::parse(&guard.resource.replacen(':', "-", 1)).map_err(|_| denied())?;
            if guards.iter().any(|(seen, _)| seen == &key) {
                return Err(denied());
            }
            let revision = Revision::parse(&guard.revision).map_err(|_| denied())?;
            guards.push((key, revision));
        }
        Ok(guards)
    }

    fn effect(&self, policy: LocalPolicy, action: &str, resource: &str) -> Effect {
        let authorized = match action {
            "knowledge.read" => &self.read,
            "knowledge.write" => &self.write,
            _ => return Effect::Deny,
        };
        if !authorized.iter().any(|item| item == resource) {
            return Effect::Deny;
        }
        let resources = [resource.to_owned()];
        if let Some(ancestor) = &self.ancestor
            && LocalPolicy::load()
                .map(|ancestor_policy| {
                    ancestor_policy.primary_child_effect(action, &resources, ancestor)
                })
                .unwrap_or(Effect::Deny)
                != Effect::Allow
        {
            return Effect::Deny;
        }
        match self.branch_role {
            Some(_) => policy.primary_child_effect(action, &resources, &self.limits),
            None => policy.secondary_effect(action, &resources, &self.limits),
        }
    }
}

pub(super) struct Host {
    pub(super) scope: Value,
    pub(super) home: PathBuf,
    pub(super) root: PathBuf,
    pub(super) actor: ProjectActor,
    pub(super) delegated: Option<Delegated>,
    pub(super) write_guards: Vec<(Key, Revision)>,
}

impl Host {
    pub(super) fn from_launch() -> Result<Self, Error> {
        let attested = std::env::var("HARMONY_KNOWLEDGE_SCOPE").map_err(|_| denied())?;
        if attested.len() > 32_768 {
            return Err(denied());
        }
        let scope: Value = serde_json::from_str(&attested).map_err(|_| denied())?;
        let live = crate::project_scope::delegation_scope(None)?;
        if scope != live {
            return Err(denied());
        }
        let root = PathBuf::from(live["root"].as_str().ok_or_else(denied)?);
        let home = PathBuf::from(std::env::var_os("HOME").ok_or_else(denied)?);
        if !home.is_absolute() {
            return Err(denied());
        }
        let delegated = match std::env::var("HARMONY_KNOWLEDGE_DELEGATION") {
            Ok(raw) if raw.len() <= 16_384 => {
                let grant: Delegated = serde_json::from_str(&raw).map_err(|_| denied())?;
                if !grant.valid() {
                    return Err(denied());
                }
                Some(grant)
            }
            Err(std::env::VarError::NotPresent) => None,
            _ => return Err(denied()),
        };
        let actor = match &delegated {
            Some(grant) => ProjectActor::Secondary(grant.agent.clone()),
            None => ProjectActor::Primary(
                std::env::var("HARMONY_PRIMARY_AGENT").unwrap_or_else(|_| "harmony".into()),
            ),
        };
        if !actor.valid() {
            return Err(denied());
        }
        let write_guards = delegated
            .as_ref()
            .map(Delegated::write_guards)
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            scope,
            home,
            root,
            actor,
            delegated,
            write_guards,
        })
    }

    pub(super) fn check_write(&self, resource: &str) -> Result<(), Error> {
        self.check("knowledge.write", resource)?;
        if let Some(grant) = &self.delegated {
            for guard in &grant.revisions {
                self.check("knowledge.read", &guard.resource)?;
            }
        }
        Ok(())
    }

    pub(super) fn check(&self, action: &str, resource: &str) -> Result<(), Error> {
        let operation = match action {
            "knowledge.read" => ProjectOperation::Read,
            "knowledge.write" => ProjectOperation::Write,
            "knowledge.approve" => ProjectOperation::ControlPlan,
            "knowledge.cleanup" => ProjectOperation::MaintainArchive,
            _ => return Err(denied()),
        };
        if !self.actor.allows(operation) {
            return Err(denied());
        }
        if crate::project_scope::delegation_scope(None)? != self.scope
            || !harmony_storage::load_preferences(Some(&self.home))
                .1
                .features
                .knowledge
        {
            return Err(denied());
        }
        let policy = LocalPolicy::load()?.without_saved();
        let effect = match &self.delegated {
            Some(grant) => grant.effect(policy, action, resource),
            None => policy.effect(action, &[resource]),
        };
        if effect == Effect::Allow
            || (matches!(action, "knowledge.approve" | "knowledge.cleanup")
                && effect == Effect::Ask)
        {
            Ok(())
        } else if action == "knowledge.read" {
            Err(Error::new(
                "knowledge_record_hidden",
                "This project Knowledge read is not permitted.",
            ))
        } else {
            Err(denied())
        }
    }
}
