//! Operator-only project preferences. A trusted caller supplies a verifier,
//! not a project selected by the request. This is not a model tool.
use harmony_storage::{Error, ProjectMemoryStore, Result, Revision};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::{
    io::{self, Read, Write},
    path::Path,
};
use time::OffsetDateTime;

use super::{
    MAX_INPUT, Source,
    store::{Open, db, harmony_home},
};
use crate::{catalog::Slot, provenance};

#[derive(Clone, Copy, Default, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum ProjectSlot {
    #[default]
    TestScope,
    ReviewOrder,
    ReferenceOrder,
}

impl ProjectSlot {
    const ALL: [Self; 3] = [Self::TestScope, Self::ReviewOrder, Self::ReferenceOrder];
}

impl From<ProjectSlot> for Slot {
    fn from(slot: ProjectSlot) -> Self {
        match slot {
            ProjectSlot::TestScope => Self::TestScope,
            ProjectSlot::ReviewOrder => Self::ReviewOrder,
            ProjectSlot::ReferenceOrder => Self::ReferenceOrder,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Summary {},
    Inspect {
        #[serde(default)]
        slot: ProjectSlot,
    },
    Set {
        #[serde(default)]
        slot: ProjectSlot,
        value: String,
        // Null means the operator reviewed an empty slot. A missing
        // field is not a reviewed base.
        #[serde(deserialize_with = "required_revision")]
        expected: Option<String>,
    },
    Forget {
        #[serde(default)]
        slot: ProjectSlot,
        expected: String,
    },
    InspectDamaged {
        slot: ProjectSlot,
    },
    ForgetDamaged {
        slot: ProjectSlot,
        expected: Vec<String>,
    },
    Verify {
        checks: Vec<Check>,
    },
    CheckOverrides {
        checks: Vec<Check>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    slot: ProjectSlot,
    revision: String,
}

fn check_revisions(checks: Vec<Check>) -> Result<Vec<(ProjectSlot, Revision)>> {
    if checks.is_empty()
        || checks.len() > ProjectSlot::ALL.len()
        || checks
            .iter()
            .enumerate()
            .any(|(index, item)| checks[..index].iter().any(|prior| prior.slot == item.slot))
    {
        return Err(Error::Limit);
    }
    checks
        .into_iter()
        .map(|check| Ok((check.slot, Revision::parse(&check.revision)?)))
        .collect()
}

fn required_revision<'de, D: Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::deserialize(input)
}

fn enabled(home: &Path) -> bool {
    harmony_storage::load_preferences(Some(home))
        .1
        .features
        .memory
}

fn open(home: &Path, create: bool, read: bool) -> Result<Option<ProjectMemoryStore>> {
    match harmony_home(home) {
        Ok(directory) => ProjectMemoryStore::open(&directory, create, read),
        Err(Error::Io(error)) if !create && error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn dispatch(
    home: &Path,
    project: &str,
    request: Request,
    verify: impl Fn() -> bool,
) -> Result<Value> {
    let check = || {
        if verify() && enabled(home) {
            Ok(())
        } else {
            Err(Error::UnsafeLocation)
        }
    };
    check()?;
    match request {
        Request::Summary {} => {
            let mut entries = Vec::with_capacity(ProjectSlot::ALL.len());
            if let Some(store) = open(home, false, true)? {
                let records = store.preferences(project)?;
                records.snapshot(|| {
                    check()?;
                    for slot in ProjectSlot::ALL {
                        if let Some(record) =
                            provenance::load_scoped(&records, Some(project), slot.into())?
                        {
                            entries.push(json!({
                                "slot": slot,
                                "value": record.fact.value,
                                "updated_utc": record.fact.updated_utc,
                            }));
                        }
                    }
                    check()
                })?;
            }
            check()?;
            Ok(json!({ "entries": entries }))
        }
        Request::Inspect { slot } => {
            let slot = slot.into();
            let current = if let Some(store) = open(home, false, true)? {
                let records = store.preferences(project)?;
                records.snapshot(|| provenance::load_scoped(&records, Some(project), slot))?
            } else {
                None
            };
            let result = if let Some(record) = current {
                json!({ "override": {
                    "value": record.fact.value, "revision": record.revision.as_str(),
                    "updated_utc": record.fact.updated_utc,
                }, "global_default": null })
            } else {
                let fallback = if let Some(store) = db(home, Open::Read)? {
                    let records = store.memory();
                    records
                        .snapshot(|| provenance::load(&records, slot))?
                        .map(|record| record.fact.value)
                } else {
                    None
                };
                json!({ "override": null, "global_default": fallback })
            };
            check()?;
            Ok(result)
        }
        Request::Set {
            slot,
            value,
            expected,
        } => {
            let admitted = Slot::from(slot).admit(&value).ok_or(Error::Limit)?;
            let expected = expected.as_deref().map(Revision::parse).transpose()?;
            let store = open(home, expected.is_none(), false)?.ok_or(Error::Conflict)?;
            let records = store.preferences(project)?;
            records.atomic(|| {
                check()?;
                provenance::put_scoped(
                    &records,
                    Some(project),
                    &admitted,
                    OffsetDateTime::now_utc().date(),
                    Source::Operator,
                    expected.as_ref(),
                )?;
                check()?;
                Ok(json!({ "saved": true }))
            })
        }
        Request::Verify { checks } => {
            let checks = check_revisions(checks)?;
            let store = open(home, false, true)?.ok_or(Error::Conflict)?;
            let records = store.preferences(project)?;
            records.snapshot(|| {
                check()?;
                for (slot, expected) in checks {
                    let current = provenance::load_scoped(&records, Some(project), slot.into())?;
                    if current.is_none_or(|record| record.revision != expected) {
                        return Err(Error::Conflict);
                    }
                }
                check()
            })?;
            Ok(json!({"verified": true}))
        }
        Request::CheckOverrides { checks } => {
            let checks = check_revisions(checks)?;
            let mut results = Vec::with_capacity(checks.len());
            if let Some(store) = open(home, false, true)? {
                let records = store.preferences(project)?;
                records.snapshot(|| {
                    check()?;
                    for (slot, expected) in checks {
                        let status =
                            match provenance::load_scoped(&records, Some(project), slot.into()) {
                                Ok(Some(record)) if record.revision == expected => "current",
                                Ok(_) => "changed",
                                Err(Error::InvalidDatabase | Error::InvalidRevision) => {
                                    "unavailable"
                                }
                                Err(error) => return Err(error),
                            };
                        results.push(json!({ "slot": slot, "status": status }));
                    }
                    check()
                })?;
            } else {
                for (slot, _) in checks {
                    results.push(json!({ "slot": slot, "status": "changed" }));
                }
            }
            check()?;
            Ok(json!({ "results": results }))
        }
        Request::InspectDamaged { slot } => {
            let store = open(home, false, true)?.ok_or(Error::Conflict)?;
            let records = store.preferences(project)?;
            let result = records.snapshot(|| {
                check()?;
                super::recovery::review(&records, Some(project), slot.into())
            })?;
            check()?;
            Ok(result)
        }
        Request::ForgetDamaged { slot, expected } => {
            let expected = super::recovery::parse(&expected)?;
            let store = open(home, false, false)?.ok_or(Error::Conflict)?;
            let records = store.preferences(project)?;
            records.atomic(|| {
                check()?;
                provenance::damaged(&records, Some(project), slot.into(), Some(&expected))?;
                check()?;
                Ok(json!({ "forgotten": true }))
            })
        }
        Request::Forget { slot, expected } => {
            let expected = Revision::parse(&expected)?;
            let store = open(home, false, false)?.ok_or(Error::Conflict)?;
            let records = store.preferences(project)?;
            records.atomic(|| {
                check()?;
                provenance::remove_scoped(&records, Some(project), slot.into(), &expected)?;
                check()?;
                Ok(json!({ "forgotten": true }))
            })
        }
    }
}

pub fn serve_project(
    home: &Path,
    project: &str,
    verify: impl Fn() -> bool,
    input: impl Read,
    mut output: impl Write,
) -> io::Result<()> {
    let mut bytes = Vec::new();
    input.take(MAX_INPUT + 1).read_to_end(&mut bytes)?;
    let response = if ProjectMemoryStore::validate_project(project).is_err() || !verify() {
        json!({ "error": "project_unavailable" })
    } else if !enabled(home) {
        json!({ "error": "disabled" })
    } else {
        match (bytes.len() as u64 <= MAX_INPUT)
            .then(|| serde_json::from_slice::<Request>(&bytes).ok())
            .flatten()
        {
            None => json!({ "error": "invalid_request" }),
            Some(request) => match dispatch(home, project, request, &verify) {
                Ok(value) => json!({ "ok": value }),
                Err(error) => json!({ "error": match error {
                    Error::Conflict => "conflict",
                    Error::Limit | Error::InvalidRevision => "unsupported_preference",
                    _ => "unavailable",
                }}),
            },
        }
    };
    serde_json::to_writer(&mut output, &response).map_err(io::Error::other)
}
