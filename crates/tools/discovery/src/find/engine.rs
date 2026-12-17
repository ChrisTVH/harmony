use crate::{
    linux::{Workspace, bad_params, normalize},
    search::{self, Results},
};
use harmony_core::Error;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    pattern: String,
    path: Option<String>,
    hidden: Option<bool>,
    limit: Option<usize>,
}

pub(crate) fn find(params: Option<Value>) -> Result<Value, Error> {
    let params: Params =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    let base = normalize(params.path.as_deref().unwrap_or("."))?;
    let pattern = search::pattern(&params.pattern)?;
    let workspace = Workspace::open_search()?;
    let limit = params.limit.unwrap_or(if workspace.is_secondary_search() {
        16
    } else {
        100
    });
    workspace.check_search_scope(&base, limit, params.hidden.unwrap_or(false))?;
    let mut result = Results::new(limit)?;
    let reason = search::files(
        &workspace,
        &base,
        params.hidden.unwrap_or(false),
        Instant::now() + Duration::from_secs(2),
        |path| {
            if search::matches(&pattern, &base, path) {
                if workspace.is_secondary_search() {
                    match workspace.regular(path) {
                        Ok(_) => {}
                        Err(error)
                            if matches!(
                                error.code,
                                "unsafe_path" | "path_not_found" | "not_regular_file"
                            ) =>
                        {
                            return Ok(None);
                        }
                        Err(error) => return Err(error),
                    }
                }
                return Ok(result.add(json!(path)));
            }
            Ok(None)
        },
    )?;
    Ok(search::response(json!({"paths":result.items}), reason))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delivery {
    base: Option<String>,
    paths: Vec<String>,
}

pub(crate) fn check_delivery(params: Option<Value>) -> Result<Value, Error> {
    let delivery: Delivery =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    if delivery.paths.len() > 128 {
        return Err(bad_params());
    }
    let workspace = Workspace::open_search()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let base = if workspace.is_secondary_search() {
        let requested = delivery.base.as_deref().ok_or_else(bad_params)?;
        let base = normalize(requested)?;
        if base != requested {
            return Err(bad_params());
        }
        workspace.check_search_scope(&base, delivery.paths.len(), false)?;
        search::check_secondary_base(&workspace, &base, deadline)?;
        Some(base)
    } else {
        if delivery.base.is_some() {
            return Err(bad_params());
        }
        None
    };
    for candidate in delivery.paths {
        let path = normalize(&candidate)?;
        if path != candidate || path == "." || !workspace.visible(&path) {
            return Err(Error::new(
                "permission_denied",
                "Workspace policy no longer permits the discovery result.",
            ));
        }
        if let Some(base) = &base {
            search::check_secondary_result(&workspace, base, &path, deadline)?;
            workspace.regular(&path)?;
            continue;
        }
        let parent = path.rsplit_once('/').map_or(".", |(dir, _)| dir);
        let _directory = workspace.readable_directory(parent)?;
        let entry = workspace.open_entry(&path, rustix::fs::OFlags::PATH)?;
        let metadata = rustix::fs::fstat(&entry).map_err(crate::linux::denied)?;
        if rustix::fs::FileType::from_raw_mode(metadata.st_mode)
            != rustix::fs::FileType::RegularFile
        {
            return Err(Error::new(
                "stale_discovery",
                "The saved file name is no longer a regular file.",
            ));
        }
    }
    Ok(json!({"checked": true}))
}
