//! Todo JSON adapter, including authority over linked records.
use super::super::Host;
use super::{Record, decode, revision};
use harmony_core::Error;
use serde_json::{Value, json};

pub(in crate::knowledge) fn todo(host: &Host, params: Value) -> Result<Value, Error> {
    use harmony_todo::{Access, Draft, Summary, TaskId, Todo, WriteReceipt};
    let tool = Todo::new(
        &host.home,
        &host.root,
        host.actor.clone(),
        |access: Access<'_>| match access {
            Access::List => host.check("knowledge.read", "list:task"),
            Access::Read(id) => host.check("knowledge.read", &format!("task:{}", id.as_str())),
            Access::ReadPlan(id) => host.check("knowledge.read", &format!("plan:{}", id.as_str())),
            Access::Create(id) | Access::Edit(id) => {
                host.check_write(&format!("task:{}", id.as_str()))
            }
        },
    )
    .with_write_guards(&host.write_guards);
    fn summary(row: Summary) -> Value {
        json!({"id": row.id, "title": row.title, "state": row.state, "plan": row.plan,
            "ready": row.ready, "updated_utc": row.updated_utc, "origin": row.origin,
            "revision": row.revision.as_str()})
    }
    fn receipt(row: WriteReceipt) -> Value {
        json!({"revision": row.revision.as_str(), "active_tasks": row.active_tasks})
    }
    match decode::<Record<Draft>>(params)? {
        Record::List { after, limit } => {
            let cursor = after.as_deref().map(TaskId::parse).transpose()?;
            let result = tool.list(cursor.as_ref(), limit)?;
            for row in &result.items {
                if let Some(plan) = &row.plan {
                    host.check("knowledge.read", &format!("plan:{}", plan.as_str()))?;
                }
            }
            Ok(
                json!({"items": result.items.into_iter().map(summary).collect::<Vec<_>>(), "next_after": result.next_after}),
            )
        }
        Record::Show { id } => {
            let found = tool.show(&TaskId::parse(&id)?)?;
            if let Some(plan) = &found.summary.plan {
                host.check("knowledge.read", &format!("plan:{}", plan.as_str()))?;
            }
            for dependency in &found.dependencies {
                host.check("knowledge.read", &format!("task:{}", dependency.as_str()))?;
            }
            Ok(
                json!({"summary": summary(found.summary), "body": found.body, "dependencies": found.dependencies}),
            )
        }
        Record::Create { id, draft } => tool.create(&TaskId::parse(&id)?, draft).map(receipt),
        Record::Edit {
            id,
            draft,
            expected,
        } => tool
            .edit(&TaskId::parse(&id)?, draft, &revision(&expected)?)
            .map(receipt),
    }
}
