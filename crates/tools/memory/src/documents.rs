//! Topic bodies contain only the current stated values. A separate index row
//! allows startup context to select a topic without opening its body.
use harmony_storage::{Error, Records, Result, Revision};
use serde::{Deserialize, Serialize};
use time::Date;

use crate::{
    broker::{Entry, Source, entries},
    catalog::Topic,
};

const MAX_DOCUMENT_BYTES: usize = 768;
const MAX_INDEX_BYTES: usize = 384;

#[derive(Serialize, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct State {
    #[serde(rename = "updated_utc")]
    latest_line_utc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edited_utc: Option<String>,
    // Size of the canonical JSON document body, including internal revision fields.
    size: usize,
    sources: Vec<Source>,
    line_revisions: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct Document {
    topic: Topic,
    path: &'static str,
    name: &'static str,
    description: &'static str,
    aliases: &'static [&'static str],
    updated_utc: String,
    size: usize,
    sources: Vec<Source>,
    revision: Option<String>,
}

impl Document {
    fn from_state(topic: Topic, state: State, revision: Option<&Revision>) -> Self {
        let (name, description, aliases) = topic.metadata();
        Self {
            topic,
            path: topic.path(),
            name,
            description,
            aliases,
            updated_utc: state.edited_utc.unwrap_or(state.latest_line_utc),
            size: state.size,
            sources: state.sources,
            revision: revision.map(|revision| revision.as_str().into()),
        }
    }
}

fn summarize(rows: &[Entry]) -> Result<Option<State>> {
    let Some(latest) = rows.iter().map(|row| row.updated_utc.as_str()).max() else {
        return Ok(None);
    };
    let size = serde_json::to_vec(rows)
        .map_err(|_| Error::InvalidDatabase)?
        .len();
    if size > MAX_DOCUMENT_BYTES {
        return Err(Error::Limit);
    }
    let mut sources = rows.iter().map(|row| row.source).collect::<Vec<_>>();
    sources.sort_unstable();
    sources.dedup();
    Ok(Some(State {
        latest_line_utc: latest.into(),
        edited_utc: None,
        size,
        sources,
        line_revisions: rows.iter().map(|row| row.revision.clone()).collect(),
    }))
}

fn valid_day(day: &str) -> bool {
    day.len() == 10
        && Date::parse(
            day,
            time::macros::format_description!("[year]-[month]-[day]"),
        )
        .is_ok()
}

fn check_state(topic: Topic, value: &str) -> Result<Option<State>> {
    if value.len() > MAX_INDEX_BYTES {
        return Err(Error::InvalidDatabase);
    }
    let parsed: Option<State> = serde_json::from_str(value).map_err(|_| Error::InvalidDatabase)?;
    if let Some(state) = &parsed
        && (state.size < 2
            || state.size > MAX_DOCUMENT_BYTES
            || state.line_revisions.is_empty()
            || state.line_revisions.len() > topic.slots().len()
            || state
                .line_revisions
                .iter()
                .any(|revision| Revision::parse(revision).is_err())
            || state.sources.is_empty()
            || state.sources.len() > state.line_revisions.len()
            || state.sources.len() > 3
            || state
                .line_revisions
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                != state.line_revisions.len()
            || state.sources.windows(2).any(|pair| pair[0] >= pair[1])
            || !valid_day(&state.latest_line_utc)
            || state
                .edited_utc
                .as_deref()
                .is_some_and(|day| !valid_day(day)))
    {
        return Err(Error::InvalidDatabase);
    }
    Ok(parsed)
}

pub(crate) fn index(records: &Records<'_>, topic: Topic) -> Result<Option<Document>> {
    if let Some(row) = records.get(&topic.index_key())? {
        return Ok(check_state(topic, &row.value)?
            .map(|state| Document::from_state(topic, state, Some(&row.revision))));
    }
    // An index lookup never falls back to reading topic rows. Pre-index
    // documents remain locally readable and can be indexed with compact.
    Ok(None)
}

pub(crate) fn open(records: &Records<'_>, topic: Topic) -> Result<(Vec<Entry>, Option<Document>)> {
    let rows = entries(records, topic.slots())?;
    let mut state = summarize(&rows)?;
    let revision = match records.get(&topic.index_key())? {
        Some(index) => {
            let mut stored = check_state(topic, &index.value)?;
            let edited_utc = stored.as_mut().and_then(|state| state.edited_utc.take());
            if stored != state {
                return Err(Error::InvalidDatabase);
            }
            if let Some(state) = &mut state {
                state.edited_utc = edited_utc;
            }
            Some(index.revision)
        }
        None => None,
    };
    Ok((
        rows,
        state.map(|state| Document::from_state(topic, state, revision.as_ref())),
    ))
}

/// Must run in the same write transaction as the associated statements.
pub(crate) fn refresh(records: &Records<'_>, topic: Topic, edit_day: Option<&str>) -> Result<bool> {
    let rows = entries(records, topic.slots())?;
    let key = topic.index_key();
    let previous = records.get(&key)?;
    let Some(mut state) = summarize(&rows)? else {
        // Index reads never fall back to topic rows. An empty topic needs no
        // marker, and compaction can remove legacy markers without touching facts.
        return match previous {
            Some(row) => {
                records.remove(&key, &row.revision)?;
                Ok(true)
            }
            None => Ok(false),
        };
    };
    state.edited_utc = edit_day.map(str::to_owned).or_else(|| {
        previous
            .as_ref()
            .and_then(|row| check_state(topic, &row.value).ok().flatten())
            .and_then(|stored| stored.edited_utc)
    });
    let value = serde_json::to_string(&state).map_err(|_| Error::InvalidDatabase)?;
    if value.len() > MAX_INDEX_BYTES {
        return Err(Error::Limit);
    }
    if previous.as_ref().is_some_and(|row| row.value == value) {
        return Ok(false);
    }
    records.put(&key, &value, previous.as_ref().map(|row| &row.revision))?;
    Ok(true)
}

/// Only explicit compaction or an approved recovery can replace a malformed
/// derived revision. The caller holds the same writer lock through refresh.
pub(crate) fn repair_index(records: &Records<'_>, topic: Topic, day: Option<&str>) -> Result<bool> {
    let key = topic.index_key();
    let removed = match records.get(&key) {
        Err(Error::InvalidRevision | Error::InvalidDatabase) => {
            records
                .memory_recovery_row(&key)?
                .ok_or(Error::Conflict)?
                .remove()?;
            true
        }
        Err(error) => return Err(error),
        Ok(_) => false,
    };
    Ok(refresh(records, topic, day)? || removed)
}

/// A second invalid slot may prevent rebuilding the topic immediately. Drop
/// only its derived index in this case so it cannot advertise outdated facts.
pub(crate) fn refresh_after_recovery(records: &Records<'_>, topic: Topic, day: &str) -> Result<()> {
    match repair_index(records, topic, Some(day)) {
        Ok(_) => Ok(()),
        Err(Error::InvalidDatabase | Error::InvalidRevision) => {
            let key = topic.index_key();
            if let Some(index) = records.get(&key)? {
                records.remove(&key, &index.revision)?;
            }
            Ok(())
        }
        Err(error) => Err(error),
    }
}
