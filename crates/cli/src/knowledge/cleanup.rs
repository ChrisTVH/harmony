//! Private cleanup preview and review receipt for local Pi operator commands.
use super::{Host, denied, records::invalid};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_knowledge::{
    cleanup::{apply_at_startup, apply_reviewed, preview},
    note_archive, plan_archive, purge_preview, restore, retirement, search_repair,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Input {
    Preview,
    Apply,
    StartupArchive,
    RebuildSearch,
    ListArchived {
        after: Option<String>,
    },
    PreviewArchiveNote {
        resource: String,
    },
    ApplyArchiveNote {
        resource: String,
    },
    PreviewRetire {
        resource: String,
        reason: retirement::Reason,
        replacement: Option<String>,
    },
    ApplyRetire {
        resource: String,
        reason: retirement::Reason,
        replacement: Option<String>,
    },
    PreviewPurge {
        after: Option<String>,
    },
    ApplyPurge {
        #[serde(rename = "after")]
        _after: Option<String>,
    },
    PreviewEarlyPurge {
        resource: String,
    },
    ApplyEarlyPurge {
        #[serde(rename = "resource")]
        _resource: String,
    },
    PreviewGroupPurge {
        resource: String,
    },
    ApplyGroupPurge {
        #[serde(rename = "resource")]
        _resource: String,
    },
    PreviewRestore {
        resource: String,
    },
    Restore {
        resource: String,
    },
}

pub(super) fn run(host: &Host, params: Value) -> Result<Value, Error> {
    if host.delegated.is_some() {
        return Err(denied());
    }
    let input: Input = serde_json::from_value(params).map_err(|_| invalid())?;
    match input {
        Input::RebuildSearch => {
            return Err(Error::new(
                "knowledge_confirmation_required",
                "Search repair requires a live operator review.",
            ));
        }
        Input::PreviewPurge { after } => {
            return preview_purge(host, PurgeSelection::Page(after.as_deref()));
        }
        Input::PreviewEarlyPurge { resource } => {
            return preview_purge(host, PurgeSelection::Early(&resource));
        }
        Input::PreviewGroupPurge { resource } => {
            return preview_purge(host, PurgeSelection::Group(&resource));
        }
        Input::ApplyPurge { .. }
        | Input::ApplyEarlyPurge { .. }
        | Input::ApplyGroupPurge { .. } => {
            return Err(Error::new(
                "knowledge_confirmation_required",
                "Permanent purge requires a live operator review.",
            ));
        }
        Input::PreviewArchiveNote { resource } => return archive_note(host, &resource, false),
        Input::ApplyArchiveNote { resource } => return archive_note(host, &resource, true),
        Input::PreviewRetire {
            resource,
            reason,
            replacement,
        } => {
            return retire_record(host, &resource, reason, replacement.as_deref(), false);
        }
        Input::ApplyRetire {
            resource,
            reason,
            replacement,
        } => {
            return retire_record(host, &resource, reason, replacement.as_deref(), true);
        }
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
    review.ensure_capacity()?;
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
    let token = review_token(
        host,
        "knowledge-reversible-archive",
        (review.timing(), changes.archives()),
    )?;
    match input {
        Input::Preview => {
            let mut body = json!({"archives": changes.archives(), "timing": review.timing()});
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

#[derive(Clone, Copy)]
enum PurgeSelection<'a> {
    Page(Option<&'a str>),
    Early(&'a str),
    Group(&'a str),
}

fn verify_purge(host: &Host, selection: PurgeSelection<'_>) -> Result<(), Error> {
    if host.delegated.is_some() {
        return Err(denied());
    }
    host.check("knowledge.cleanup", "purge")?;
    match selection {
        PurgeSelection::Early(_) => host.check("knowledge.cleanup", "purge_early")?,
        PurgeSelection::Group(_) => host.check("knowledge.cleanup", "purge_group")?,
        PurgeSelection::Page(_) => {}
    }
    Ok(())
}

fn purge_visible(policy: &LocalPolicy, resource: &str) -> bool {
    policy.effect("knowledge.read", &[resource]) == Effect::Allow
        && policy.effect("knowledge.write", &[resource]) == Effect::Allow
}

fn prepare_purge(
    host: &Host,
    selection: PurgeSelection<'_>,
) -> Result<purge_preview::Review, Error> {
    let verify = || verify_purge(host, selection);
    verify()?;
    let policy = LocalPolicy::load()?.without_saved();
    let visible = |resource: &str| purge_visible(&policy, resource);
    match selection {
        PurgeSelection::Page(after) => {
            purge_preview::preview(&host.home, &host.root, after, verify, visible)
        }
        PurgeSelection::Early(target) => {
            if !visible(target) {
                return Err(denied());
            }
            purge_preview::preview_early(&host.home, &host.root, target, verify, visible)
        }
        PurgeSelection::Group(target) => {
            if !visible(target) {
                return Err(denied());
            }
            purge_preview::preview_group(&host.home, &host.root, target, verify, visible)
        }
    }
}

fn preview_purge(host: &Host, selection: PurgeSelection<'_>) -> Result<Value, Error> {
    Ok(json!({"preview": prepare_purge(host, selection)?.page()}))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum MaintenanceRequest {
    RebuildSearch,
    #[serde(rename = "preview_purge")]
    Page {
        after: Option<String>,
    },
    #[serde(rename = "preview_early_purge")]
    Early {
        resource: String,
    },
    #[serde(rename = "preview_group_purge")]
    Group {
        resource: String,
    },
}

enum ReviewedMaintenance<'a> {
    Purge(PurgeSelection<'a>, purge_preview::Review),
    Rebuild(search_repair::Review),
}

impl<'a> ReviewedMaintenance<'a> {
    fn prepare(host: &Host, request: &'a MaintenanceRequest) -> Result<Self, Error> {
        let selection = match request {
            MaintenanceRequest::Page { after } => PurgeSelection::Page(after.as_deref()),
            MaintenanceRequest::Early { resource } => PurgeSelection::Early(resource),
            MaintenanceRequest::Group { resource } => PurgeSelection::Group(resource),
            MaintenanceRequest::RebuildSearch => {
                if host.delegated.is_some() {
                    return Err(denied());
                }
                return search_repair::prepare(&host.home, &host.root, || {
                    host.check("knowledge.cleanup", "rebuild_search")
                })
                .map(Self::Rebuild);
            }
        };
        prepare_purge(host, selection).map(|review| Self::Purge(selection, review))
    }

    fn preview(&self) -> Value {
        match self {
            Self::Purge(_, review) => json!(review.page()),
            Self::Rebuild(_) => json!({"operation": "rebuild_search"}),
        }
    }

    fn apply(self, host: &Host) -> Result<Value, Error> {
        match self {
            Self::Purge(selection, review) => {
                let verify = || verify_purge(host, selection);
                let policy = LocalPolicy::load()?.without_saved();
                let receipt = purge_preview::apply_reviewed(
                    &host.home,
                    &host.root,
                    &review,
                    verify,
                    |resource| purge_visible(&policy, resource),
                )?;
                serde_json::to_value(receipt).map_err(|_| invalid())
            }
            Self::Rebuild(review) => {
                search_repair::rebuild(&host.home, &host.root, &review, || {
                    host.check("knowledge.cleanup", "rebuild_search")
                })?;
                Ok(json!({"rebuilt": true}))
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Consent {
    confirm: String,
}

fn maintenance_frame(input: &mut impl io::BufRead, limit: u64) -> io::Result<Option<Vec<u8>>> {
    use io::{BufRead, Read};
    let mut frame = Vec::new();
    input.take(limit + 1).read_until(b'\n', &mut frame)?;
    if frame.len() as u64 > limit || frame.pop() != Some(b'\n') {
        return Ok(None);
    }
    Ok(Some(frame))
}

fn maintenance_reply(output: &mut impl io::Write, reply: super::Reply) -> io::Result<()> {
    serde_json::to_writer(&mut *output, &reply).map_err(io::Error::other)?;
    output.write_all(b"\n")?;
    output.flush()
}

/// An operator host holds both ends of this one-shot private exchange. The
/// ordinary preview RPC never returns a value that can be used to commit.
pub(crate) fn serve_maintenance(
    mut input: impl io::BufRead,
    mut output: impl io::Write,
) -> io::Result<()> {
    let Some(frame) = maintenance_frame(&mut input, 4096)? else {
        return Ok(());
    };
    let request = match serde_json::from_slice::<MaintenanceRequest>(&frame) {
        Ok(value) => value,
        Err(_) => return maintenance_reply(&mut output, super::Reply::Err { error: invalid() }),
    };
    let (host, review) = match Host::from_launch().and_then(|host| {
        let review = ReviewedMaintenance::prepare(&host, &request)?;
        Ok((host, review))
    }) {
        Ok(value) => value,
        Err(error) => return maintenance_reply(&mut output, super::Reply::Err { error }),
    };
    let mut random = [0u8; 32];
    use ring::rand::SecureRandom;
    if ring::rand::SystemRandom::new().fill(&mut random).is_err() {
        return maintenance_reply(&mut output, super::Reply::Err { error: denied() });
    }
    let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let issued = Instant::now();
    maintenance_reply(
        &mut output,
        super::Reply::Ok {
            ok: json!({"preview": review.preview(), "challenge": nonce}),
        },
    )?;
    let Some(frame) = maintenance_frame(&mut input, 256)? else {
        return Ok(());
    };
    let valid = serde_json::from_slice::<Consent>(&frame).is_ok_and(|value| value.confirm == nonce)
        && issued.elapsed() < Duration::from_secs(600);
    if !valid {
        return maintenance_reply(
            &mut output,
            super::Reply::Err {
                error: Error::new(
                    "knowledge_confirmation_required",
                    "This maintenance confirmation is missing or expired.",
                ),
            },
        );
    }
    let result = review.apply(&host);
    maintenance_reply(
        &mut output,
        match result {
            Ok(ok) => super::Reply::Ok { ok },
            Err(error) => super::Reply::Err { error },
        },
    )
}

fn list_archived(host: &Host, after: Option<&str>) -> Result<Value, Error> {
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

fn archive_note(host: &Host, resource: &str, apply: bool) -> Result<Value, Error> {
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

fn retire_record(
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
