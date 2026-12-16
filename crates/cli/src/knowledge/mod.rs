//! Project Knowledge routing for a local, attested Pi host.
mod records;

use harmony_core::{
    Error,
    knowledge::{ProjectActor, record_visible},
    permissions::{Effect, LocalPolicy},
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

struct Host {
    scope: Value,
    home: PathBuf,
    root: PathBuf,
    actor: ProjectActor,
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
        let actor = ProjectActor::Primary(
            std::env::var("HARMONY_PRIMARY_AGENT").unwrap_or_else(|_| "harmony".into()),
        );
        if !actor.valid() {
            return Err(denied());
        }
        Ok(Self {
            scope,
            home,
            root,
            actor,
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
        let effect = LocalPolicy::load()?.effect(action, &[resource]);
        if effect == Effect::Allow || (action == "knowledge.approve" && effect == Effect::Ask) {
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
        }
    })();
    let reply = match result {
        Ok(ok) => Reply::Ok { ok },
        Err(error) => Reply::Err { error },
    };
    serde_json::to_writer(&mut output, &reply).map_err(io::Error::other)
}
