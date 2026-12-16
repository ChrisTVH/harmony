//! Revision checks and bounded titles for a restricted secondary. No record bodies returned.
use super::{Host, denied, exact_resource, records::invalid};
use harmony_core::Error;
use harmony_storage::{Error as StorageError, Key, ProjectKnowledge, Revision};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Input {
    Verify { checks: Vec<Check> },
    Summarize { checks: Vec<Check> },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    resource: String,
    revision: String,
    approved_revision: Option<String>,
}

#[derive(Deserialize)]
struct Header {
    title: String,
    plan: Option<String>,
}

fn stale() -> Error {
    Error::new(
        "knowledge_evidence_stale",
        "Knowledge evidence changed or is no longer active. Output was withheld.",
    )
}

fn store_error(error: StorageError) -> Error {
    match error {
        StorageError::EvidenceStale => stale(),
        _ => Error::new(
            "knowledge_store",
            "Could not verify the project Knowledge snapshot.",
        ),
    }
}

pub(super) fn verify(host: &Host, params: Value) -> Result<Value, Error> {
    if host.delegated.is_none() {
        return Err(denied());
    }
    let (checks, summarize) = match serde_json::from_value(params).map_err(|_| invalid())? {
        Input::Verify { checks } => (checks, false),
        Input::Summarize { checks } => (checks, true),
    };
    let limit = if summarize { 5 } else { 8 };
    if !(1..=limit).contains(&checks.len()) {
        return Err(invalid());
    }
    let mut heads = Vec::with_capacity(checks.len());
    let mut approved = Vec::new();
    for check in &checks {
        if !exact_resource(&check.resource) {
            return Err(invalid());
        }
        let key = Key::parse(&check.resource.replacen(':', "-", 1)).map_err(|_| invalid())?;
        if heads.iter().any(|(seen, _)| seen == &key) {
            return Err(invalid());
        }
        heads.push((
            key,
            Revision::parse(&check.revision).map_err(|_| invalid())?,
        ));
        if let Some(revision) = &check.approved_revision {
            if summarize {
                return Err(invalid());
            }
            let slug = check.resource.strip_prefix("plan:").ok_or_else(invalid)?;
            approved.push((slug, Revision::parse(revision).map_err(|_| invalid())?));
        }
    }
    let authorize = || -> Result<(), Error> {
        for check in &checks {
            host.check("knowledge.read", &check.resource)?;
        }
        Ok(())
    };
    authorize()?;
    let identity = ProjectKnowledge::existing_identity(&host.root)
        .map_err(store_error)?
        .ok_or_else(stale)?;
    let db = ProjectKnowledge::open_existing(&host.root, true)
        .map_err(store_error)?
        .ok_or_else(stale)?;
    let (items, linked_plans) = db
        .records()
        .snapshot(|| {
            db.verify_active_revisions(&heads)?;
            for (slug, expected) in &approved {
                if db.approved_plan_baseline_revision(slug)?.as_ref() != Some(expected) {
                    return Err(StorageError::EvidenceStale);
                }
            }
            let mut items = Vec::new();
            let mut linked_plans = Vec::new();
            if summarize {
                for (check, (key, revision)) in checks.iter().zip(&heads) {
                    let row = db
                        .active_handoff_header(key)?
                        .ok_or(StorageError::EvidenceStale)?;
                    if &row.revision != revision {
                        return Err(StorageError::EvidenceStale);
                    }
                    let header: Header = serde_json::from_str(&row.value)
                        .map_err(|_| StorageError::InvalidDatabase)?;
                    if let Some(slug) = header.plan {
                        let plan = format!("plan:{slug}");
                        if !exact_resource(&plan) {
                            return Err(StorageError::InvalidDatabase);
                        }
                        if !linked_plans.contains(&plan) {
                            linked_plans.push(plan);
                        }
                    }
                    items.push(json!({
                        "resource": check.resource,
                        "revision": revision.as_str(),
                        "title": header.title,
                    }));
                }
            }
            Ok((items, linked_plans))
        })
        .map_err(store_error)?;
    // Match Todo's list visibility: an invisible parent plan also hides its task heading.
    // Do not disclose the linkage in the response.
    for plan in linked_plans {
        host.check("knowledge.read", &plan)?;
    }
    authorize()?;
    if ProjectKnowledge::existing_identity(&host.root).map_err(store_error)? != Some(identity) {
        return Err(stale());
    }
    if summarize {
        Ok(json!({"items": items}))
    } else {
        Ok(json!({"verified": true}))
    }
}
