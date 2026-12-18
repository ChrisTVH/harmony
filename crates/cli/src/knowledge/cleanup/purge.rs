//! Scoped preview and authorization for irreversible maintenance.
use super::super::{Host, denied};
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy},
};
use harmony_knowledge::purge_preview;
use serde_json::{Value, json};

#[derive(Clone, Copy)]
pub(super) enum PurgeSelection<'a> {
    Page(Option<&'a str>),
    Early(&'a str),
    Group(&'a str),
}

pub(super) fn verify_purge(host: &Host, selection: PurgeSelection<'_>) -> Result<(), Error> {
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

pub(super) fn purge_visible(policy: &LocalPolicy, resource: &str) -> bool {
    policy.effect("knowledge.read", &[resource]) == Effect::Allow
        && policy.effect("knowledge.write", &[resource]) == Effect::Allow
}

pub(super) fn prepare_purge(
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

pub(super) fn preview_purge(host: &Host, selection: PurgeSelection<'_>) -> Result<Value, Error> {
    Ok(json!({"preview": prepare_purge(host, selection)?.page()}))
}
