//! Dispatch reversible cleanup and expose read-only purge previews.
mod archive;
mod maintenance;
mod purge;

pub(super) use archive::archive_plan;
pub(crate) use maintenance::serve_maintenance;

use super::{Host, denied, records::invalid};
use archive::{archive_note, list_archived, restore_record, retire_record};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_knowledge::{
    cleanup::{apply_at_startup, apply_reviewed, preview},
    retirement,
};
use purge::{PurgeSelection, preview_purge};
use serde::Deserialize;
use serde_json::{Value, json};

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
