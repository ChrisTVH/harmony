use crate::{
    linux::{Workspace, bad_params, denied, normalize},
    search::{self, Results, Truncation},
};
use harmony_core::Error;
use harmony_generic::io::read_bounded;
use regex::RegexBuilder;
use rustix::fs::{self, FileType, OFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::File,
    time::{Duration, Instant},
};

const MAX_FILE: usize = 512 * 1024;
const MAX_TOTAL: usize = 32 * 1024 * 1024;
const MAX_LINE: usize = 1024;
// Reserve headroom in the 64 KiB JSONL frame for the response and escaped ID.
const MAX_CAPTURE_BYTES: usize = 56 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    pattern: String,
    path: Option<String>,
    include: Option<String>,
    literal: Option<bool>,
    ignore_case: Option<bool>,
    hidden: Option<bool>,
    context: Option<usize>,
    limit: Option<usize>,
}

fn clipped(line: &str) -> Value {
    let end = line.floor_char_boundary(line.len().min(MAX_LINE));
    json!({"text": &line[..end], "line_truncated":end < line.len()})
}

fn clipped_match(line: &str, matched: regex::Match<'_>) -> Value {
    if line.len() <= MAX_LINE {
        return clipped(line);
    }
    let width = matched.len().min(MAX_LINE);
    let before = (MAX_LINE - width) / 2;
    let start = line
        .ceil_char_boundary(
            matched
                .start()
                .saturating_sub(before)
                .min(line.len() - MAX_LINE),
        )
        .min(matched.start());
    let end = line.floor_char_boundary((start + MAX_LINE).min(line.len()));
    json!({"text": &line[start..end], "line_truncated":true, "excerpt_byte_offset": start,
        "match_start_byte": matched.start(), "match_end_byte": matched.end()})
}

fn revision(file: &File) -> Result<String, Error> {
    let m = fs::fstat(file).map_err(denied)?;
    Ok(format!(
        "{}:{}:{}:{}:{}:{}:{}",
        m.st_dev, m.st_ino, m.st_size, m.st_mtime, m.st_mtime_nsec, m.st_ctime, m.st_ctime_nsec
    ))
}

fn stale() -> Error {
    Error::new(
        "stale_discovery",
        "A source changed; the saved excerpts cannot be delivered.",
    )
}

pub(crate) fn grep(params: Option<Value>) -> Result<Value, Error> {
    run(params, false)
}

pub(crate) fn capture(params: Option<Value>) -> Result<Value, Error> {
    run(params, true)
}

fn run(params: Option<Value>, capture: bool) -> Result<Value, Error> {
    let params: Params =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    let context = params.context.unwrap_or(0);
    if capture && (context > 1 || params.hidden == Some(true) || params.limit.unwrap_or(8) > 8) {
        return Err(bad_params());
    }
    if params.pattern.is_empty() || params.pattern.len() > 1024 || context > 5 {
        return Err(bad_params());
    }
    let expression = if params.literal == Some(true) {
        regex::escape(&params.pattern)
    } else {
        params.pattern
    };
    let regex = RegexBuilder::new(&expression)
        .case_insensitive(params.ignore_case.unwrap_or(false))
        .size_limit(1024 * 1024)
        .dfa_size_limit(1024 * 1024)
        .build()
        .map_err(|_| Error::new("invalid_pattern", "Invalid or overly complex search regex."))?;
    let base = normalize(params.path.as_deref().unwrap_or("."))?;
    let include = params.include.as_deref().map(search::pattern).transpose()?;
    let workspace = if capture {
        Workspace::open_search()?
    } else {
        Workspace::open()?
    };
    workspace.check_search_scope(
        &base,
        params.limit.unwrap_or(8),
        params.hidden.unwrap_or(false),
    )?;
    let entry = workspace.open_entry(&base, OFlags::PATH)?;
    let kind = FileType::from_raw_mode(fs::fstat(&entry).map_err(denied)?.st_mode);
    if workspace.is_secondary_search() && (context != 0 || kind != FileType::Directory) {
        return Err(bad_params());
    }
    let scope = if kind == FileType::RegularFile {
        base.rsplit_once('/').map_or(".", |(dir, _)| dir)
    } else {
        &base
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut scanned = 0;
    let mut skipped = 0;
    let mut result = Results::new(params.limit.unwrap_or(if capture { 8 } else { 100 }))?;
    let mut sources = BTreeMap::new();
    let mut visit = |path: &str| -> search::Progress {
        if Instant::now() >= deadline {
            return Ok(Some(Truncation::Deadline));
        }
        if scanned >= MAX_TOTAL {
            return Ok(Some(Truncation::ScanBytes));
        }
        if include
            .as_ref()
            .is_some_and(|glob| !search::matches(glob, scope, path))
        {
            return Ok(None);
        }
        let file = match workspace.regular(path) {
            Ok(file) => file,
            Err(error)
                if matches!(
                    error.code,
                    "path_not_found" | "unsafe_path" | "not_regular_file" | "discovery_failed"
                ) =>
            {
                skipped += 1;
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let limit = MAX_FILE.min(MAX_TOTAL - scanned);
        let before_read = capture.then(|| revision(&file)).transpose()?;
        let loaded = read_bounded(&file, limit).map_err(|_| {
            Error::new("discovery_failed", "A workspace file failed while reading.")
        })?;
        if let Some(expected) = &before_read
            && revision(&file)? != *expected
        {
            return Err(stale());
        }
        scanned += loaded.bytes.len() + usize::from(loaded.exceeded);
        if loaded.exceeded && limit < MAX_FILE {
            return Ok(Some(Truncation::ScanBytes));
        }
        if loaded.exceeded || loaded.bytes.contains(&0) {
            skipped += 1;
            return Ok(None);
        }
        let Ok(text) = std::str::from_utf8(&loaded.bytes) else {
            skipped += 1;
            return Ok(None);
        };
        let lines: Vec<_> = text.lines().collect();
        for (i, line) in lines.iter().enumerate() {
            if Instant::now() >= deadline {
                return Ok(Some(Truncation::Deadline));
            }
            let Some(matched) = regex.find(line) else {
                continue;
            };
            let before = &lines[i.saturating_sub(context)..i];
            let after = &lines[i + 1..lines.len().min(i + 1 + context)];
            let item = json!({
                "path":path,"line":i + 1,"match":clipped_match(line, matched),
                "before":before.iter().copied().map(clipped).collect::<Vec<_>>(),
                "after":after.iter().copied().map(clipped).collect::<Vec<_>>()
            });
            if let Some(reason) = result.add(item) {
                return Ok(Some(reason));
            }
            if let Some(expected) = &before_read {
                sources
                    .entry(path.to_owned())
                    .or_insert_with(|| expected.clone());
            }
        }
        Ok(None)
    };
    let reason = match kind {
        FileType::Directory => search::files(
            &workspace,
            &base,
            params.hidden.unwrap_or(false),
            deadline,
            &mut visit,
        )?,
        FileType::RegularFile => visit(&base)?,
        _ => {
            return Err(Error::new(
                "not_regular_file",
                "Search a directory or regular file.",
            ));
        }
    };
    if capture {
        return bounded_capture(&base, result.items, reason, skipped, &sources);
    }
    Ok(search::response(
        json!({"matches":result.items,"skipped_files":skipped}),
        reason,
    ))
}

fn bounded_capture(
    base: &str,
    mut matches: Vec<Value>,
    mut reason: Option<Truncation>,
    skipped: usize,
    sources: &BTreeMap<String, String>,
) -> Result<Value, Error> {
    loop {
        let retained: std::collections::BTreeSet<_> = matches
            .iter()
            .filter_map(|item| item["path"].as_str())
            .collect();
        let evidence: Vec<_> = sources
            .iter()
            .filter(|(path, _)| retained.contains(path.as_str()))
            .map(|(path, revision)| json!({ "path": path, "revision": revision }))
            .collect();
        let capture = json!({"base":base,"sources":evidence,
            "result":search::response(json!({"matches":matches,"skipped_files":skipped}),reason)});
        if serde_json::to_vec(&capture)
            .expect("capture serializes")
            .len()
            <= MAX_CAPTURE_BYTES
        {
            return Ok(capture);
        }
        if matches.pop().is_none() {
            return Err(Error::new(
                "limit_exceeded",
                "Grep capture exceeds the response budget.",
            ));
        }
        reason = Some(Truncation::ResponseBytes);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeliverySource {
    path: String,
    revision: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delivery {
    base: String,
    sources: Vec<DeliverySource>,
}

pub(crate) fn check_delivery(params: Option<Value>) -> Result<Value, Error> {
    let input: Delivery =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    let base = normalize(&input.base)?;
    if base != input.base || input.sources.len() > 8 {
        return Err(bad_params());
    }
    let workspace = Workspace::open_search()?;
    workspace.check_search_scope(&base, input.sources.len(), false)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    if workspace.is_secondary_search() {
        search::check_secondary_base(&workspace, &base, deadline)?;
    } else {
        workspace.open_entry(&base, OFlags::PATH)?;
    }
    for source in input.sources {
        let path = normalize(&source.path)?;
        if path == "."
            || path != source.path
            || source.revision.is_empty()
            || source.revision.len() > 192
            || (base != "."
                && path != base
                && !path
                    .strip_prefix(&base)
                    .is_some_and(|rest| rest.starts_with('/')))
        {
            return Err(bad_params());
        }
        if workspace.is_secondary_search() {
            search::check_secondary_result(&workspace, &base, &path, deadline)?;
        }
        if revision(&workspace.regular(&path)?)? != source.revision {
            return Err(stale());
        }
    }
    Ok(json!({ "checked": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_budget_includes_escaped_text_and_retained_sources() {
        let mut sources = BTreeMap::new();
        let mut matches = Vec::new();
        for index in 0..8 {
            let path = format!("fixture-{index}/{}.txt", "\"".repeat(247));
            let item = json!({"path":path, "match":clipped(&"\t".repeat(1024)),
                "before":[clipped(&"\t".repeat(1024))],"after":[clipped(&"\t".repeat(1024))]});
            sources.insert(path, "1:2:3:4:5:6:7".to_owned());
            matches.push(item);
        }
        let capture = bounded_capture(".", matches, None, 0, &sources)
            .unwrap_or_else(|error| panic!("{}", error.code));
        let matches = capture["result"]["matches"].as_array().unwrap();
        let proof = capture["sources"].as_array().unwrap();
        assert_eq!(capture["result"]["truncated"], true);
        assert_eq!(capture["result"]["truncation_reason"], "response_bytes");
        assert!(!matches.is_empty() && matches.len() < 8);
        assert_eq!(matches.len(), proof.len());
        assert!(
            matches
                .iter()
                .zip(proof)
                .all(|(item, source)| item["path"] == source["path"])
        );
        assert!(serde_json::to_vec(&capture).unwrap().len() <= MAX_CAPTURE_BYTES);
    }
}
