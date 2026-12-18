//! Notepad JSON adapter; policy stays with the attested host.
use super::super::Host;
use super::{Record, decode, revision};
use harmony_core::Error;
use serde::Deserialize;
use serde_json::{Value, json};

pub(in crate::knowledge) fn notepad(host: &Host, params: Value) -> Result<Value, Error> {
    use harmony_notepad::{Access, Draft, NoteId, Notepad, Summary, WriteReceipt};
    let tool = Notepad::new(
        &host.home,
        &host.root,
        host.actor.clone(),
        |access: Access<'_>| match access {
            Access::List => host.check("knowledge.read", "list:note"),
            Access::Read(id) => host.check("knowledge.read", &format!("note:{}", id.as_str())),
            Access::Create(id) | Access::Edit(id) => {
                host.check_write(&format!("note:{}", id.as_str()))
            }
        },
    )
    .with_write_guards(&host.write_guards);
    fn summary(row: Summary) -> Value {
        json!({"id": row.id, "title": row.title, "updated_utc": row.updated_utc,
            "origin": row.origin, "revision": row.revision.as_str()})
    }
    fn receipt(row: WriteReceipt) -> Value {
        json!({"revision": row.revision.as_str(), "active_notes": row.active_notes, "near_capacity": row.near_capacity})
    }
    if params.get("changes").is_some() {
        #[derive(Deserialize)]
        #[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
        enum Partial {
            Edit {
                id: String,
                expected: String,
                changes: harmony_notepad::Changes,
            },
        }
        let Partial::Edit {
            id,
            expected,
            changes,
        } = decode(params)?;
        return tool
            .change(&NoteId::parse(&id)?, changes, &revision(&expected)?)
            .map(receipt);
    }
    match decode::<Record<Draft>>(params)? {
        Record::List { after, limit } => {
            let cursor = after.as_deref().map(NoteId::parse).transpose()?;
            let result = tool.list(cursor.as_ref(), limit)?;
            Ok(
                json!({"items": result.items.into_iter().map(summary).collect::<Vec<_>>(),
                "next_after": result.next_after}),
            )
        }
        Record::Show { id } => {
            let found = tool.show(&NoteId::parse(&id)?)?;
            Ok(json!({"summary": summary(found.summary), "body": found.body}))
        }
        Record::Create { id, draft } => tool.create(&NoteId::parse(&id)?, draft).map(receipt),
        Record::Edit {
            id,
            draft,
            expected,
        } => tool
            .edit(&NoteId::parse(&id)?, draft, &revision(&expected)?)
            .map(receipt),
    }
}
