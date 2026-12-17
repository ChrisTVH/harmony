//! Pure patch planning over snapshots supplied by Pi. Never opens a filesystem path.

use std::collections::{BTreeMap, BTreeSet};

use harmony_core::{Capability, Error};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::apply::text::{TextErrorKind, apply_with_budget};
use crate::grammar::{self, Action};

pub const CAPABILITY: Capability = Capability {
    operation: "patch.scratch",
    summary: "Plan a patch over caller-supplied scratch text without opening files.",
    permissions: &[],
};
const ROOT: &str = "/tmp/harmony/";
const MAX_OPERATIONS: usize = 4;
const MAX_PATCH: usize = 32 * 1024;
const MAX_SNAPSHOT: usize = 8 * 1024;
const MAX_FILE: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    patch_text: String,
    files: Option<Vec<File>>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct File {
    path: String,
    text: Option<String>,
}

fn limit() -> Error {
    Error::new(
        "limit_exceeded",
        "Scratch patch exceeds the file or text limit.",
    )
}

fn path(path: &str) -> Result<&str, Error> {
    if path.len() <= 240
        && path.strip_prefix(ROOT).is_some_and(|rest| {
            rest.split('/').all(|part| {
                part.len() <= 64
                    && part.bytes().enumerate().all(|(i, c)| {
                        c.is_ascii_alphanumeric() || b"_-".contains(&c) || (i != 0 && c == b'.')
                    })
                    && !part.is_empty()
            })
        })
    {
        Ok(path)
    } else {
        Err(Error::new(
            "invalid_path",
            "Scratch patch paths must all be exact virtual files below /tmp/harmony/.",
        ))
    }
}

pub fn plan(params: Option<Value>) -> Result<Value, Error> {
    let params: Params = serde_json::from_value(params.unwrap_or_default())
        .map_err(|_| Error::new("invalid_request", "Invalid scratch patch request."))?;
    if params.patch_text.len() > MAX_PATCH {
        return Err(limit());
    }
    let operations = grammar::parse(&params.patch_text).map_err(|error| Error {
        code: "invalid_patch",
        message: error.message,
        data: Some(json!({ "line": error.line })),
    })?;
    if operations.len() > MAX_OPERATIONS {
        return Err(limit());
    }
    let mut paths = BTreeSet::new();
    for op in &operations {
        let mut insert = |name: &str| {
            path(name)?;
            if paths.insert(name.to_owned()) {
                Ok(())
            } else {
                Err(Error::new(
                    "invalid_path",
                    "Each scratch patch path can appear only once.",
                ))
            }
        };
        insert(&op.path)?;
        if let Action::Update { to: Some(to), .. } = &op.action {
            insert(to)?;
        }
    }
    let Some(files) = params.files else {
        return Ok(json!({ "paths": paths }));
    };
    let mut images = BTreeMap::new();
    for File { path, text } in files {
        if !paths.contains(&path) || images.insert(path, text).is_some() {
            return Err(Error::new(
                "invalid_request",
                "Scratch snapshot does not match the patch paths.",
            ));
        }
    }
    if images.len() != paths.len() {
        return Err(Error::new(
            "invalid_request",
            "Scratch snapshot does not match the patch paths.",
        ));
    }
    validate(&images)?;
    let exists = || {
        Error::new(
            "already_exists",
            "A scratch patch destination already exists.",
        )
    };
    let missing = || Error::new("missing_file", "A scratch patch source does not exist.");
    let mut scan_budget = 2 * 1024 * 1024;
    for op in operations {
        let previous = images.get_mut(&op.path).expect("snapshot validated");
        match op.action {
            Action::Add(lines) => {
                if previous.is_some() {
                    return Err(exists());
                }
                *previous = Some(if lines.is_empty() {
                    String::new()
                } else {
                    lines.join("\n") + "\n"
                });
            }
            Action::Delete => {
                previous.take().ok_or_else(missing)?;
            }
            Action::Update { to, hunks } => {
                let source = previous.take().ok_or_else(missing)?;
                let body = apply_with_budget(source.as_bytes(), &hunks, &mut scan_budget, false)
                    .map_err(|failure| {
                        let mut error = match failure.kind {
                            TextErrorKind::InvalidText => Error::new(
                                "invalid_patch_text",
                                "Scratch patch requires consistent text line endings.",
                            ),
                            TextErrorKind::Mismatch => Error::new(
                                "context_mismatch",
                                "Scratch patch context did not match.",
                            ),
                            TextErrorKind::Ambiguous => Error::new(
                                "ambiguous_context",
                                "Scratch patch context matches more than once.",
                            ),
                            TextErrorKind::Limit => Error::new(
                                "patch_work_limit",
                                "Split the scratch patch into fewer hunks.",
                            ),
                        };
                        if let Some(line) = failure.line {
                            error.data = Some(json!({"line": line}));
                        }
                        error
                    })?;
                let text = String::from_utf8(body).map_err(|_| {
                    Error::new("invalid_patch", "Scratch patch did not produce UTF-8 text.")
                })?;
                if let Some(to) = to {
                    let target = images.get_mut(&to).expect("move path validated");
                    if target.is_some() {
                        return Err(exists());
                    }
                    *target = Some(text);
                } else {
                    *previous = Some(text);
                }
            }
        }
    }
    validate(&images)?;
    Ok(
        json!({ "files": images.into_iter().map(|(path, text)| File { path, text }).collect::<Vec<_>>() }),
    )
}

fn validate(images: &BTreeMap<String, Option<String>>) -> Result<(), Error> {
    let mut total = 0;
    for text in images.values().flatten() {
        if text.len() > MAX_FILE || text.contains('\0') {
            return Err(limit());
        }
        total += text.len();
    }
    if total > MAX_SNAPSHOT {
        return Err(limit());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn planned(value: Value) -> Value {
        plan(Some(value)).unwrap_or_else(|error| panic!("{}: {}", error.code, error.message))
    }

    #[test]
    fn plans_an_exact_update_and_move_from_in_memory_snapshots() {
        let patch = "*** Begin Patch\n*** Update File: /tmp/harmony/a\n*** Move to: /tmp/harmony/b\n@@\n-old\n+new\n*** End Patch\n";
        assert_eq!(
            planned(json!({ "patchText": patch })),
            json!({ "paths": ["/tmp/harmony/a","/tmp/harmony/b"] })
        );
        assert_eq!(
            planned(json!({ "patchText": patch, "files": [
            { "path": "/tmp/harmony/a", "text": "old\r\n" }, { "path": "/tmp/harmony/b", "text": null }
        ] })),
            json!({ "files": [
            { "path": "/tmp/harmony/a", "text": null }, { "path": "/tmp/harmony/b", "text": "new\r\n" }
        ] })
        );
    }

    #[test]
    fn explains_scratch_hunk_failures_without_returning_content() {
        let patch =
            "*** Begin Patch\n*** Update File: /tmp/harmony/a\n@@\n-old\n+new\n*** End Patch\n";
        for (text, code, line) in [
            ("other\n", "context_mismatch", Some(3)),
            ("old\nold\n", "ambiguous_context", Some(3)),
            ("old\r\nother\n", "invalid_patch_text", None),
        ] {
            let error = plan(Some(json!({"patchText": patch,
                "files": [{"path":"/tmp/harmony/a","text":text}]
            })))
            .unwrap_err();
            assert_eq!(error.code, code);
            assert_eq!(error.data, line.map(|n| json!({"line":n})));
        }
    }

    #[test]
    fn rejects_cross_namespace_paths_and_extra_snapshots() {
        let mixed = "*** Begin Patch\n*** Add File: /tmp/harmony/a\n+x\n*** Delete File: project.txt\n*** End Patch\n";
        assert_eq!(
            plan(Some(json!({ "patchText": mixed }))).unwrap_err().code,
            "invalid_path"
        );
        let patch = "*** Begin Patch\n*** Add File: /tmp/harmony/a\n+x\n*** End Patch\n";
        assert_eq!(
            plan(Some(json!({ "patchText": patch, "files": [
            { "path": "/tmp/harmony/a", "text": null }, { "path": "/tmp/harmony/b", "text": null },
        ] })))
            .unwrap_err()
            .code,
            "invalid_request"
        );
    }
}
