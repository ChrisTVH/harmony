//! Project Knowledge routing for a local, attested Pi host.
mod cleanup;
mod records;

pub(crate) use cleanup::serve_maintenance;

use harmony_core::{
    Error,
    knowledge::{ProjectActor, record_visible},
    permissions::{Effect, LocalPolicy, SecondaryLimits},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    path::PathBuf,
};

const LIMIT: usize = 1_250_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    tool: Tool,
    params: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Tool {
    Notepad,
    Todo,
    Plan,
    Search,
    Cleanup,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Reply {
    Ok { ok: Value },
    Err { error: Error },
}

fn denied() -> Error {
    Error::new(
        "knowledge_denied",
        "The project or Knowledge permission could not be verified.",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delegated {
    agent: String,
    limits: SecondaryLimits,
    read: Vec<String>,
    write: Vec<String>,
}

fn exact_resource(resource: &str) -> bool {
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
        !self.read.is_empty()
            && self.read.len() <= 8
            && self.write.len() <= 8
            && self.read.iter().all(|resource| exact_resource(resource))
            && self
                .write
                .iter()
                .all(|resource| self.read.contains(resource))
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
        policy.secondary_effect(action, &[resource.to_owned()], &self.limits)
    }
}

struct Host {
    scope: Value,
    home: PathBuf,
    root: PathBuf,
    actor: ProjectActor,
    delegated: Option<Delegated>,
}

impl Host {
    fn from_launch() -> Result<Self, Error> {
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
        Ok(Self {
            scope,
            home,
            root,
            actor,
            delegated,
        })
    }

    fn check(&self, action: &str, resource: &str) -> Result<(), Error> {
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

fn search(host: &Host, params: Value) -> Result<Value, Error> {
    #[derive(Deserialize)]
    #[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
    enum Input {
        Search { query: String },
    }
    let Input::Search { query } = serde_json::from_value(params).map_err(|_| records::invalid())?;
    host.check("knowledge.read", "search")?;
    let result = harmony_knowledge::search_scoped(&host.root, &query, |kind, id| {
        record_visible(host.check("knowledge.read", &format!("{kind}:{id}")))
    })?;
    host.check("knowledge.read", "search")?;
    Ok(result)
}

pub(crate) fn serve(input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut bytes = Vec::new();
    input.take((LIMIT + 1) as u64).read_to_end(&mut bytes)?;
    let result = (|| {
        if bytes.len() > LIMIT {
            return Err(records::invalid());
        }
        let Call { tool, params } =
            serde_json::from_slice(&bytes).map_err(|_| records::invalid())?;
        let host = Host::from_launch()?;
        match tool {
            Tool::Notepad => records::notepad(&host, params),
            Tool::Todo => records::todo(&host, params),
            Tool::Plan => records::plan(&host, params),
            Tool::Search => search(&host, params),
            Tool::Cleanup => cleanup::run(&host, params),
        }
    })();
    let reply = match result {
        Ok(ok) => Reply::Ok { ok },
        Err(error) => Reply::Err { error },
    };
    serde_json::to_writer(&mut output, &reply).map_err(io::Error::other)
}
