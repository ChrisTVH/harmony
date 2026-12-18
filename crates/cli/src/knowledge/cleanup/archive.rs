//! Reversible record lifecycle, including exact review inputs.
use super::super::{Host, denied, records::invalid};
use super::{authorize_archives, expect_review, review_token};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_knowledge::{note_archive, plan_archive, restore, retirement};
use serde_json::{Value, json};

pub(super) fn list_archived(host: &Host, after: Option<&str>) -> Result<Value, Error> {
    host.check("knowledge.cleanup", "archive")?;
    let policy = LocalPolicy::load()?.without_saved();
    let scope = review_token(host, "knowledge-archive-cursor", ())?;
    let page = restore::list(
        &host.home,
        &host.root,
        after,
        || host.check("knowledge.cleanup", "archive"),
        |resource| Ok(policy.effect("knowledge.read", &[resource]) == Effect::Allow),
        |entry| {
            use std::fmt::Write;
            let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
            digest.update(scope.as_bytes());
            digest.update(entry.key.as_str().as_bytes());
            digest.update(entry.revision.as_str().as_bytes());
            digest
                .finish()
                .as_ref()
                .iter()
                .fold(String::from("a"), |mut token, byte| {
                    let _ = write!(token, "{byte:02x}");
                    token
                })
        },
    )?;
    serde_json::to_value(page).map_err(|_| invalid())
}

pub(super) fn archive_note(host: &Host, resource: &str, apply: bool) -> Result<Value, Error> {
    let verify = || {
        host.check("knowledge.cleanup", "archive")?;
        authorize_archives(&[resource.to_owned()])
    };
    let review = note_archive::preview(&host.home, &host.root, resource, verify)?;
    let token = review_token(host, "knowledge-archive-note", review.details())?;
    if !apply {
        return Ok(json!({"preview": review.details(), "token": token}));
    }
    expect_review(&token)?;
    let revision = note_archive::apply_reviewed(&host.home, &host.root, &review, verify)?;
    Ok(json!({"archived": resource, "revision": revision}))
}

pub(super) fn retire_record(
    host: &Host,
    resource: &str,
    reason: retirement::Reason,
    replacement: Option<&str>,
    apply: bool,
) -> Result<Value, Error> {
    let verify = || host.check("knowledge.cleanup", "archive");
    let authorize = |source: &str, replacement: Option<&str>, plan: Option<&str>| {
        authorize_archives(&[source.to_owned()])?;
        let policy = LocalPolicy::load()?.without_saved();
        for reference in replacement.into_iter().chain(plan) {
            if policy.effect("knowledge.read", &[reference]) != Effect::Allow {
                return Err(denied());
            }
        }
        Ok(())
    };
    let review = retirement::preview(
        &host.home,
        &host.root,
        resource,
        reason,
        replacement,
        &verify,
        &authorize,
    )?;
    let token = review_token(host, "knowledge-retire-record", &review.details)?;
    if !apply {
        return Ok(json!({"preview":review.details, "token":token}));
    }
    expect_review(&token)?;
    let revision =
        retirement::apply_reviewed(&host.home, &host.root, &review, &verify, &authorize)?;
    Ok(json!({"archived":resource, "revision":revision}))
}

pub(super) fn restore_record(host: &Host, resource: &str, apply: bool) -> Result<Value, Error> {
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

pub(in crate::knowledge) fn archive_plan(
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
