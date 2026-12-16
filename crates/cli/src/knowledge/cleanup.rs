//! Private cleanup preview and review receipt for local Pi operator commands.
use super::{Host, denied, records::invalid};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_knowledge::{
    cleanup::{apply_at_startup, apply_reviewed, preview},
    plan_archive, restore,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Input {
    Preview,
    Apply,
    StartupArchive,
    ListArchived { after: Option<String> },
    PreviewRestore { resource: String },
    Restore { resource: String },
}

pub(super) fn run(host: &Host, params: Value) -> Result<Value, Error> {
    if host.delegated.is_some() {
        return Err(denied());
    }
    let input: Input = serde_json::from_value(params).map_err(|_| invalid())?;
    match input {
        Input::ListArchived { after } => return list_archived(host, after.as_deref()),
        Input::PreviewRestore { resource } => return restore_record(host, &resource, false),
        Input::Restore { resource } => return restore_record(host, &resource, true),
        Input::Preview | Input::Apply | Input::StartupArchive => {}
    }

    let startup = matches!(input, Input::StartupArchive);
    if startup && std::env::var("HARMONY_KNOWLEDGE_STARTUP_ARCHIVE").as_deref() != Ok("1") {
        return Err(denied());
    }
    let confirm_scope = || {
        host.check("knowledge.cleanup", "archive")?;
        if startup {
            let policy = LocalPolicy::load()?.without_saved();
            for resource in ["archive", "startup_archive"] {
                if policy.effect("knowledge.cleanup", &[resource]) != Effect::Allow {
                    return Err(denied());
                }
            }
        }
        Ok(())
    };
    let review = preview(&host.home, &host.root, confirm_scope)?;
    let changes = review.changes();
    let resources: Vec<_> = changes
        .archives()
        .iter()
        .map(|item| item.resource())
        .collect();
    let verify = || {
        confirm_scope()?;
        authorize_archives(&resources)
    };
    // The note count is a separate read, not part of the reviewed archive set.
    let note_warning = || -> Result<Option<usize>, Error> {
        let policy = LocalPolicy::load()?.without_saved();
        Ok(changes
            .note_capacity_warning()
            .filter(|_| policy.effect("knowledge.read", &["list:note"]) == Effect::Allow))
    };
    verify()?;
    if startup {
        // No approval token, no initialization, and no write transaction for an empty scan.
        // Explicit live policy authorizes only this reversible retention batch.
        let note_capacity_warning = note_warning()?;
        let archived = if resources.is_empty() {
            0
        } else {
            apply_at_startup(&host.home, &host.root, &review, verify)?
        };
        return Ok(json!({"archived": archived, "note_capacity_warning": note_capacity_warning}));
    }
    let token = review_token(host, "knowledge-reversible-archive", changes.archives())?;
    match input {
        Input::Preview => {
            let mut body = json!({"archives": changes.archives()});
            if let Some(count) = note_warning()? {
                body["note_capacity_warning"] = json!(count);
            }
            Ok(json!({"preview": body, "token": token}))
        }
        Input::Apply => {
            expect_review(&token)?;
            let count = apply_reviewed(&host.home, &host.root, &review, verify)?;
            Ok(json!({"archived": count}))
        }
        _ => Err(invalid()),
    }
}

fn authorize_archives(resources: &[String]) -> Result<(), Error> {
    let policy = LocalPolicy::load()?.without_saved();
    // Evaluate each resource separately: the generic matcher rejects large
    // sets, but Knowledge commits the entire reviewed set or none of it.
    for resource in resources {
        let one = std::slice::from_ref(resource);
        if policy.effect("knowledge.read", one) != Effect::Allow
            || policy.effect("knowledge.write", one) != Effect::Allow
        {
            return Err(denied());
        }
    }
    Ok(())
}

fn review_token(
    host: &Host,
    purpose: &str,
    review: impl serde::Serialize,
) -> Result<String, Error> {
    let rules = std::env::var("HARMONY_PERMISSION_RULES").map_err(|_| denied())?;
    let packet = serde_json::to_vec(&(&purpose, &host.scope, &host.actor, rules, review))
        .map_err(|_| invalid())?;
    let digest = ring::digest::digest(&ring::digest::SHA256, &packet);
    use std::fmt::Write;
    Ok(digest
        .as_ref()
        .iter()
        .fold(String::with_capacity(64), |mut token, byte| {
            let _ = write!(token, "{byte:02x}");
            token
        }))
}

fn expect_review(token: &str) -> Result<(), Error> {
    if std::env::var("HARMONY_KNOWLEDGE_APPROVAL").as_deref() == Ok(token) {
        Ok(())
    } else {
        Err(Error::new(
            "knowledge_stale",
            "Knowledge changed or was not reviewed. Run the preview again.",
        ))
    }
}

fn list_archived(host: &Host, after: Option<&str>) -> Result<Value, Error> {
    host.check("knowledge.cleanup", "archive")?;
    let policy = LocalPolicy::load()?.without_saved();
    let page = restore::list(
        &host.home,
        &host.root,
        after,
        || host.check("knowledge.cleanup", "archive"),
        |resource| Ok(policy.effect("knowledge.read", &[resource]) == Effect::Allow),
    )?;
    serde_json::to_value(page).map_err(|_| invalid())
}

fn restore_record(host: &Host, resource: &str, apply: bool) -> Result<Value, Error> {
    let verify = || host.check("knowledge.cleanup", "restore");
    let authorize = |selected: &str, plan: Option<&str>| {
        let policy = LocalPolicy::load()?.without_saved();
        if policy.effect("knowledge.read", &[selected]) != Effect::Allow
            || policy.effect("knowledge.write", &[selected]) != Effect::Allow
            || plan.is_some_and(|plan| policy.effect("knowledge.read", &[plan]) != Effect::Allow)
        {
            return Err(denied());
        }
        Ok(())
    };
    let review = restore::preview(&host.home, &host.root, resource, verify, authorize)?;
    let token = review_token(host, "knowledge-restore-archive", review.details())?;
    if apply {
        expect_review(&token)?;
        let revision = restore::apply_reviewed(&host.home, &host.root, &review, verify, authorize)?;
        Ok(json!({"restored": resource, "revision": revision}))
    } else {
        Ok(json!({"preview": review.details(), "token": token}))
    }
}

pub(super) fn archive_plan(
    host: &Host,
    request: plan_archive::Request<'_>,
    apply: bool,
) -> Result<Value, Error> {
    if host.delegated.is_some() {
        return Err(denied());
    }
    let replacement = request.replacement.map(|next| format!("plan:{}", next.id));
    let verify = || {
        host.check("knowledge.cleanup", "archive")?;
        if let Some(resource) = &replacement {
            let policy = LocalPolicy::load()?.without_saved();
            if policy.effect("knowledge.read", std::slice::from_ref(resource)) != Effect::Allow {
                return Err(denied());
            }
        }
        Ok(())
    };
    let review = plan_archive::preview(
        &host.home,
        &host.root,
        &host.actor,
        request,
        verify,
        authorize_archives,
    )?;
    let token = review_token(host, "knowledge-plan-archive", review.details())?;
    if !apply {
        return Ok(json!({"preview": review.details(), "token": token}));
    }
    expect_review(&token)?;
    let receipt = plan_archive::apply_reviewed(
        &host.home,
        &host.root,
        &host.actor,
        &review,
        verify,
        authorize_archives,
    )?;
    serde_json::to_value(receipt).map_err(|_| invalid())
}
