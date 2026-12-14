//! Private local goal operations. Only the operator subprocess can dispatch them.
mod model;
mod scope;
mod store;

use std::path::PathBuf;

use harmony_core::{Error, Request};
use serde_json::{Value, json};

use model::{Goal, Input, Scope};
use store::Store;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ScopedInput {
    scope: String,
    input: Input,
}

fn changed() -> Error {
    Error::new(
        "goal_scope",
        "The physical project or launcher profile changed.",
    )
}

pub(crate) fn dispatch(request: Request) -> Result<Value, Error> {
    let scope = scope::current()?;
    let key = serde_json::to_string(&scope).map_err(|_| changed())?;
    if request.operation == "goal.scope" && request.params.is_none() {
        return Ok(json!(key));
    }
    if request.operation != "goal" {
        return Err(Error::new(
            "unknown_operation",
            "Unknown operator operation.",
        ));
    }
    let request: ScopedInput =
        serde_json::from_value(request.params.unwrap_or_default()).map_err(|_| model::invalid())?;
    if request.scope != key {
        return Err(changed());
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| Error::new("goal_store", "The operator home is unavailable."))?;
    let store = Store::open(&home, &scope_key(&key))?;
    let reverify = || {
        if scope::current()? == scope {
            Ok(())
        } else {
            Err(changed())
        }
    };
    run(&store, &scope, request.input, reverify)
}

fn scope_key(serialized: &str) -> String {
    use std::fmt::Write;
    let digest = ring::digest::digest(&ring::digest::SHA256, serialized.as_bytes());
    let mut name = String::with_capacity(64);
    for byte in digest.as_ref() {
        let _ = write!(name, "{byte:02x}");
    }
    name
}

fn run(
    store: &Store,
    scope: &Scope,
    input: Input,
    reverify: impl Fn() -> Result<(), Error>,
) -> Result<Value, Error> {
    let scoped = |goal: Goal| {
        if &goal.scope == scope {
            Ok(goal)
        } else {
            Err(store::missing())
        }
    };
    let visible = |goal: Goal, mutated: bool, archived: bool| {
        reverify().map_err(|error| if mutated {
            Error::new("goal_outcome_unknown", "The record was saved, but its project could not be reverified. Inspect it from the original project before retrying.")
        } else { error })?;
        let mut value = json!(goal);
        // Only the record fields needed by the local UI cross the subprocess boundary.
        let _ = value.as_object_mut().map(|fields| fields.remove("scope"));
        value["archived"] = json!(archived);
        Ok(value)
    };
    match input {
        Input::List => {
            let mut entries = Vec::new();
            for id in store.ids()? {
                let goal = scoped(store.load(id)?)?;
                entries.push(json!({ "id": id, "state": goal.state }));
            }
            reverify()?;
            Ok(json!(entries))
        }
        Input::New {
            objective,
            criteria,
        } => {
            // Validate content before consuming a durable ID.
            let mut goal = Goal::new(1, scope.clone(), objective, criteria)?;
            reverify()?;
            goal.id = store.reserve_id()?;
            reverify()?;
            store.save(&goal, true)?;
            visible(goal, true, false)
        }
        Input::Inspect { id } => {
            let (goal, archived) = store.inspect(id)?;
            visible(scoped(goal)?, false, archived)
        }
        Input::Attach { id } => {
            let goal = scoped(store.load(id)?)?;
            if !goal.state.active() {
                return Err(model::closed());
            }
            visible(goal, false, false)
        }
        Input::Archive {
            id,
            revision,
            confirm,
        } => {
            let goal = scoped(store.load(id)?)?;
            if revision != goal.revision {
                return Err(Error::new(
                    "goal_stale",
                    "The goal changed. Review its current revision before archiving.",
                ));
            }
            if !confirm || goal.state.active() {
                return Err(Error::new(
                    "goal_transition",
                    "Only a closed goal can be archived with explicit confirmation.",
                ));
            }
            reverify()?;
            store.archive(id)?;
            visible(goal, true, true)
        }
        Input::Update {
            id,
            revision,
            change,
        } => {
            let mut goal = scoped(store.load(id)?)?;
            goal.update(revision, change)?;
            reverify()?;
            store.save(&goal, false)?;
            visible(goal, true, false)
        }
    }
}
