//! Private sidebar read; the model-facing Knowledge tools cannot request this.
use super::{Host, denied, exact_resource, records};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_storage::ProjectKnowledge;
use serde::Deserialize;
use serde_json::{Value, json};

fn scope(host: &Host) -> Result<([bool; 3], bool), Error> {
    if host.delegated.is_some() {
        return Err(denied());
    }
    let listed = ["list:plan", "list:task", "list:note"]
        .map(|resource| host.check("knowledge.read", resource).is_ok());
    let archived = host.check("knowledge.cleanup", "archive").is_ok();
    if listed.iter().all(|allow| !allow) && !archived {
        return Err(denied());
    }
    Ok((listed, archived))
}

pub(super) fn run(host: &Host, params: Value) -> Result<Value, Error> {
    #[derive(Deserialize)]
    #[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
    enum Request {
        Overview,
    }
    let Request::Overview = serde_json::from_value(params).map_err(|_| records::invalid())?;
    let (listed, archived) = scope(host)?;
    let policy = LocalPolicy::load()?.without_saved();
    let readable = |resource: String| {
        exact_resource(&resource) && policy.effect("knowledge.read", &[resource]) == Effect::Allow
    };
    let invalid = |_| {
        Error::new(
            "knowledge_unavailable",
            "Knowledge overview is unavailable.",
        )
    };
    let counts = match ProjectKnowledge::open_existing(&host.root, true).map_err(invalid)? {
        None => Default::default(),
        Some(db) => db
            .overview(archived, |family, id, plan, is_archived| {
                let index = match family {
                    "plan" => 0,
                    "task" => 1,
                    "note" => 2,
                    _ => return false,
                };
                (if is_archived { archived } else { listed[index] })
                    && readable(format!("{family}:{id}"))
                    && plan.is_none_or(|id| readable(format!("plan:{id}")))
            })
            .map_err(invalid)?,
    };
    if scope(host)? != (listed, archived) {
        return Err(denied());
    }
    Ok(json!({
        "plans": { "draft": counts.plans_draft, "approved": counts.plans_approved,
            "revision_pending": counts.plans_revision_pending },
        "tasks": { "pending": counts.tasks_pending, "in_progress": counts.tasks_in_progress,
            "completed": counts.tasks_completed, "cancelled": counts.tasks_cancelled },
        "notes": counts.notes,
        "archived": { "plans": counts.archived_plans, "tasks": counts.archived_tasks, "notes": counts.archived_notes },
    }))
}
