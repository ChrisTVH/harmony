use super::Host;
use harmony_core::Error;
use harmony_storage::Revision;
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn invalid() -> Error {
    Error::new(
        "knowledge_invalid",
        "Invalid project Knowledge operation or arguments.",
    )
}

fn decode<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, Error> {
    serde_json::from_value(params).map_err(|_| invalid())
}

fn revision(expected: &str) -> Result<Revision, Error> {
    Revision::parse(expected).map_err(|_| invalid())
}

fn page() -> usize {
    10
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Record<D> {
    List {
        after: Option<String>,
        #[serde(default = "page")]
        limit: usize,
    },
    Show {
        id: String,
    },
    Create {
        id: String,
        draft: D,
    },
    Edit {
        id: String,
        draft: D,
        expected: String,
    },
}

pub(super) fn notepad(host: &Host, params: Value) -> Result<Value, Error> {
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

pub(super) fn todo(host: &Host, params: Value) -> Result<Value, Error> {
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

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum View {
    Latest,
    Approved,
}
fn latest() -> View {
    View::Latest
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanWindow {
    offset: usize,
    limit: usize,
    document_revision: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum PlanCall {
    List {
        after: Option<String>,
        #[serde(default = "page")]
        limit: usize,
    },
    Show {
        id: String,
        #[serde(default = "latest")]
        version: View,
        window: Option<PlanWindow>,
    },
    Progress {
        id: String,
    },
    Create {
        id: String,
        draft: harmony_plan::Draft,
    },
    Revise {
        id: String,
        draft: harmony_plan::Draft,
        expected: String,
    },
    Approve {
        id: String,
        expected: String,
    },
    ClosePreview {
        id: String,
        expected: String,
    },
    Close {
        id: String,
        expected: String,
    },
    RejectPreview {
        id: String,
        expected: String,
    },
    Reject {
        id: String,
        expected: String,
    },
    SupersedePreview {
        id: String,
        expected: String,
        replacement: WireReplacement,
    },
    Supersede {
        id: String,
        expected: String,
        replacement: WireReplacement,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireReplacement {
    id: String,
    expected: String,
}

impl WireReplacement {
    fn request(&self) -> harmony_knowledge::plan_archive::ReplacementRequest<'_> {
        harmony_knowledge::plan_archive::ReplacementRequest {
            id: &self.id,
            expected: &self.expected,
        }
    }
}

pub(super) fn plan(host: &Host, params: Value) -> Result<Value, Error> {
    use harmony_plan::{Access, Plan, PlanId, State, Summary, Version};
    let tool = Plan::new(
        &host.home,
        &host.root,
        host.actor.clone(),
        |access: Access<'_>| match access {
            Access::List => host.check("knowledge.read", "list:plan"),
            Access::Read(id, _) => host.check("knowledge.read", &format!("plan:{}", id.as_str())),
            Access::ReadTask(id) => host.check("knowledge.read", &format!("task:{id}")),
            Access::Create(id) | Access::Revise(id) => {
                host.check_write(&format!("plan:{}", id.as_str()))
            }
            Access::Approve(id, expected) => {
                let live =
                    std::env::var("HARMONY_KNOWLEDGE_APPROVAL").map_err(|_| super::denied())?;
                if live != format!("{}:{}", id.as_str(), expected.as_str()) {
                    return Err(super::denied());
                }
                host.check("knowledge.approve", &format!("plan:{}", id.as_str()))
            }
        },
    )
    .with_write_guards(&host.write_guards);
    fn summary(row: Summary) -> Value {
        let state = match row.state {
            State::LegacyDraft => "legacy_draft",
            State::Draft => "draft",
            State::Approved => "approved",
            State::RevisionPending => "revision_pending",
        };
        json!({"id": row.id.as_str(), "title": row.title, "state": state, "updated_utc": row.updated_utc,
            "origin": row.origin, "revision": row.revision.as_str(),
            "approved_revision": row.approved_revision.as_ref().map(Revision::as_str)})
    }
    fn receipt(row: Revision) -> Value {
        json!({"revision": row.as_str()})
    }
    use harmony_knowledge::plan_archive::{Request, Transition};
    let archive = |slug: &str, expected: &str, transition, replacement, apply| {
        super::cleanup::archive_plan(
            host,
            Request {
                transition,
                slug,
                expected,
                replacement,
            },
            apply,
        )
    };
    match decode::<PlanCall>(params)? {
        PlanCall::ClosePreview { id, expected } => {
            archive(&id, &expected, Transition::Close, None, false)
        }
        PlanCall::Close { id, expected } => archive(&id, &expected, Transition::Close, None, true),
        PlanCall::RejectPreview { id, expected } => {
            archive(&id, &expected, Transition::Reject, None, false)
        }
        PlanCall::Reject { id, expected } => {
            archive(&id, &expected, Transition::Reject, None, true)
        }
        PlanCall::SupersedePreview {
            id,
            expected,
            replacement,
        } => archive(
            &id,
            &expected,
            Transition::Supersede,
            Some(replacement.request()),
            false,
        ),
        PlanCall::Supersede {
            id,
            expected,
            replacement,
        } => archive(
            &id,
            &expected,
            Transition::Supersede,
            Some(replacement.request()),
            true,
        ),
        PlanCall::List { after, limit } => {
            let cursor = after.as_deref().map(PlanId::parse).transpose()?;
            let result = tool.list(cursor.as_ref(), limit)?;
            Ok(
                json!({"items": result.items.into_iter().map(summary).collect::<Vec<_>>(),
                "next_after": result.next_after.as_ref().map(PlanId::as_str)}),
            )
        }
        PlanCall::Show {
            id,
            version,
            window,
        } => {
            let version = match version {
                View::Latest => Version::Latest,
                View::Approved => Version::Approved,
            };
            let mut row = tool.show(&PlanId::parse(&id)?, version)?;
            let mut range = None;
            if let Some(window) = window {
                if !(1..=8192).contains(&window.limit)
                    || window.offset > 200_000
                    || (window.offset > 0 && window.document_revision.is_none())
                {
                    return Err(invalid());
                }
                if let Some(pin) = window.document_revision
                    && revision(&pin)? != row.document_revision
                {
                    return Err(Error::new(
                        "plan_stale",
                        "Plan changed. Restart at offset zero.",
                    ));
                }
                let mut chars = row.content.body.chars();
                if window.offset > 0 && chars.nth(window.offset - 1).is_none() {
                    return Err(invalid());
                }
                let body: String = chars.by_ref().take(window.limit).collect();
                let next = chars.next().map(|_| window.offset + window.limit);
                row.content.body = body;
                range = Some(json!({"offset": window.offset, "next_offset": next}));
            }
            let mut result = json!({"summary": summary(row.summary), "draft": row.content, "approved_by": row.approved_by,
                "version": if row.version == Version::Approved { "approved" } else { "latest" },
                "document_revision": row.document_revision.as_str()});
            if let Some(window) = range {
                result["window"] = window;
            }
            Ok(result)
        }
        PlanCall::Progress { id } => {
            let p = tool.progress(&PlanId::parse(&id)?)?;
            Ok(json!({"pending": p.pending,"in_progress": p.in_progress,
                "completed": p.completed,"cancelled": p.cancelled}))
        }
        PlanCall::Create { id, draft } => tool.create(&PlanId::parse(&id)?, draft).map(receipt),
        PlanCall::Revise {
            id,
            draft,
            expected,
        } => tool
            .revise(&PlanId::parse(&id)?, draft, &revision(&expected)?)
            .map(receipt),
        PlanCall::Approve { id, expected } => tool
            .approve(&PlanId::parse(&id)?, &revision(&expected)?)
            .map(receipt),
    }
}
