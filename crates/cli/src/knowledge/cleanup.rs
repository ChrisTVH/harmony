//! Private cleanup preview and review receipt for local Pi operator commands.
use super::{Host, denied, records::invalid};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_knowledge::{
    cleanup::{apply_reviewed, preview},
    restore,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Input {
    Preview,
    Apply,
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
        Input::Preview | Input::Apply => {}
    }

    let confirm_scope = || host.check("knowledge.cleanup", "archive");
    let review = preview(&host.home, &host.root, confirm_scope)?;
    let changes = review.changes();
    let resources: Vec<_> = changes
        .archives()
        .iter()
        .map(|item| item.resource())
        .collect();
    let verify = || {
        confirm_scope()?;
        let policy = LocalPolicy::load()?.without_saved();
        // A maintenance grant is not a shortcut around per-record restrictions.
        if (!resources.is_empty()
            && (policy.effect("knowledge.read", &resources) != Effect::Allow
                || policy.effect("knowledge.write", &resources) != Effect::Allow))
            || (changes.note_capacity_warning().is_some()
                && policy.effect("knowledge.read", &["list:note"]) != Effect::Allow)
        {
            return Err(denied());
        }
        Ok(())
    };
    verify()?;
    let token = review_token(host, "knowledge-reversible-archive", changes)?;
    match input {
        Input::Preview => Ok(json!({"preview": changes, "token": token})),
        Input::Apply => {
            expect_review(&token)?;
            let count = apply_reviewed(&host.home, &host.root, &review, verify)?;
            Ok(json!({"archived": count}))
        }
        _ => Err(invalid()),
    }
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
