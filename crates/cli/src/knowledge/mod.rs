//! Project Knowledge routing for a local, attested Pi host.
mod authority;
mod cleanup;
mod evidence;
mod overview;
mod records;

pub(crate) use cleanup::serve_maintenance;

use authority::{Host, denied, exact_resource};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Read, Write};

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
    Evidence,
    Overview,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Reply {
    Ok { ok: Value },
    Err { error: Error },
}

fn search(host: &Host, params: Value) -> Result<Value, Error> {
    #[derive(Deserialize)]
    #[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
    enum Input {
        Search { query: String },
    }
    let Input::Search { query } = serde_json::from_value(params).map_err(|_| records::invalid())?;
    host.check("knowledge.read", "search")?;
    // Only the primary can hold the search capability; delegation grants
    // exact records only. Keep the live scope and preferences checks on both
    // sides, but compile the launcher's immutable rules once per search.
    if host.delegated.is_some() {
        return Err(denied());
    }
    let policy = LocalPolicy::load()?.without_saved();
    let result = harmony_knowledge::search_scoped(&host.root, &query, |kind, id| {
        Ok(policy.effect("knowledge.read", &[format!("{kind}:{id}")]) == Effect::Allow)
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
            Tool::Evidence => evidence::verify(&host, params),
            Tool::Overview => overview::run(&host, params),
        }
    })();
    let reply = match result {
        Ok(ok) => Reply::Ok { ok },
        Err(error) => Reply::Err { error },
    };
    serde_json::to_writer(&mut output, &reply).map_err(io::Error::other)
}
