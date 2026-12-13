use crate::{
    linux::{Workspace, bad_params, denied, normalize},
    search::{self, Results},
};
use harmony_core::Error;
use harmony_generic::io::read_bounded;
use regex::RegexBuilder;
use rustix::fs::{self, FileType, OFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const MAX_FILE: usize = 512 * 1024;
const MAX_TOTAL: usize = 32 * 1024 * 1024;
const MAX_LINE: usize = 1024;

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

pub(crate) fn grep(params: Option<Value>) -> Result<Value, Error> {
    let params: Params =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    let context = params.context.unwrap_or(0);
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
    let workspace = Workspace::open()?;
    let entry = workspace.open_entry(&base, OFlags::PATH)?;
    let kind = FileType::from_raw_mode(fs::fstat(&entry).map_err(denied)?.st_mode);
    let scope = if kind == FileType::RegularFile {
        base.rsplit_once('/').map_or(".", |(dir, _)| dir)
    } else {
        &base
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut scanned = 0;
    let mut skipped = 0;
    let mut result = Results::new(params.limit.unwrap_or(100))?;
    let mut visit = |path: &str| -> Result<bool, Error> {
        if Instant::now() >= deadline || scanned >= MAX_TOTAL {
            return Ok(false);
        }
        if include
            .as_ref()
            .is_some_and(|glob| !search::matches(glob, scope, path))
        {
            return Ok(true);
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
                return Ok(true);
            }
            Err(error) => return Err(error),
        };
        let limit = MAX_FILE.min(MAX_TOTAL - scanned);
        let loaded = read_bounded(file, limit).map_err(|_| {
            Error::new("discovery_failed", "A workspace file failed while reading.")
        })?;
        scanned += loaded.bytes.len() + usize::from(loaded.exceeded);
        if loaded.exceeded && limit < MAX_FILE {
            return Ok(false);
        }
        if loaded.exceeded || loaded.bytes.contains(&0) {
            skipped += 1;
            return Ok(true);
        }
        let Ok(text) = std::str::from_utf8(&loaded.bytes) else {
            skipped += 1;
            return Ok(true);
        };
        let lines: Vec<_> = text.lines().collect();
        for (i, line) in lines.iter().enumerate() {
            if Instant::now() >= deadline {
                return Ok(false);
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
            if !result.add(item) {
                return Ok(false);
            }
        }
        Ok(true)
    };
    let complete = match kind {
        FileType::Directory => search::files(
            &workspace,
            &base,
            params.hidden.unwrap_or(false),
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
    Ok(
        json!({"matches":result.items,"truncated":result.truncated || !complete,"skipped_files":skipped}),
    )
}
