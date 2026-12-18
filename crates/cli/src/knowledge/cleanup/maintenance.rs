//! Private two-frame operator exchange for reviewed maintenance.
use super::super::{Host, Reply, denied, records::invalid};
use super::purge::{PurgeSelection, prepare_purge, purge_visible, verify_purge};
use harmony_core::{Error, permissions::LocalPolicy};
use harmony_knowledge::{purge_preview, search_repair};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io,
    time::{Duration, Instant},
};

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

fn maintenance_reply(output: &mut impl io::Write, reply: Reply) -> io::Result<()> {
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
        Err(_) => return maintenance_reply(&mut output, Reply::Err { error: invalid() }),
    };
    let (host, review) = match Host::from_launch().and_then(|host| {
        let review = ReviewedMaintenance::prepare(&host, &request)?;
        Ok((host, review))
    }) {
        Ok(value) => value,
        Err(error) => return maintenance_reply(&mut output, Reply::Err { error }),
    };
    let mut random = [0u8; 32];
    use ring::rand::SecureRandom;
    if ring::rand::SystemRandom::new().fill(&mut random).is_err() {
        return maintenance_reply(&mut output, Reply::Err { error: denied() });
    }
    let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let issued = Instant::now();
    maintenance_reply(
        &mut output,
        Reply::Ok {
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
            Reply::Err {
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
            Ok(ok) => Reply::Ok { ok },
            Err(error) => Reply::Err { error },
        },
    )
}
