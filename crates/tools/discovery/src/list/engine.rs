use crate::linux::{Workspace, bad_params, denied, normalize};
use harmony_core::Error;
use rustix::fs::FileType;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const MAX_ENTRIES_SCANNED: usize = 100_000;
const MAX_PAGE: usize = 500;
const MAX_PAGE_BYTES: usize = 48 * 1024;

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Params {
    path: Option<String>,
    after: Option<String>,
    limit: Option<usize>,
}

pub(super) struct Page {
    pub(super) path: String,
    pub(super) after: Option<String>,
    pub(super) limit: usize,
}

pub(super) fn parse(params: Option<Value>) -> Result<Page, Error> {
    let request: Params = params
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| bad_params())?
        .unwrap_or_default();
    let path = normalize(request.path.as_deref().unwrap_or("."))?;
    let limit = request.limit.unwrap_or(100);
    if !(1..=MAX_PAGE).contains(&limit)
        || request.after.as_deref().is_some_and(|name| {
            name.len() > 255
                || name.is_empty()
                || name.contains(['/', '\0'])
                || matches!(name, "." | "..")
        })
    {
        return Err(bad_params());
    }
    Ok(Page {
        path,
        after: request.after,
        limit,
    })
}

pub(crate) fn list(params: Option<Value>) -> Result<Value, Error> {
    let page = parse(params)?;
    let workspace = Workspace::open_listing()?;
    workspace.check_listing_scope(&page.path, page.limit)?;
    let dir = workspace.directory(&page.path)?;
    enumerate(&workspace, page, dir)
}

pub(super) fn enumerate(
    workspace: &Workspace,
    page: Page,
    mut dir: rustix::fs::Dir,
) -> Result<Value, Error> {
    let Page {
        path,
        after: cursor,
        limit,
    } = page;
    let mut kept = BTreeMap::new();
    let mut skipped_non_utf8 = 0;
    let deadline = Instant::now() + Duration::from_secs(2);
    for (index, entry) in dir.by_ref().enumerate() {
        if index == MAX_ENTRIES_SCANNED || Instant::now() >= deadline {
            return Err(Error::new(
                "limit_exceeded",
                "Directory exceeds the time or entry budget for an ordered listing.",
            ));
        }
        let entry = entry.map_err(denied)?;
        let Ok(name) = entry.file_name().to_str() else {
            if !workspace.is_secondary_listing() {
                skipped_non_utf8 += 1;
            }
            continue;
        };
        if matches!(name, "." | "..")
            || name.eq_ignore_ascii_case(".git")
            || harmony_core::workspace::sensitive_component(name)
            || cursor.as_deref().is_some_and(|cursor| name <= cursor)
        {
            continue;
        }
        let resource = if path == "." {
            name.to_owned()
        } else {
            format!("{path}/{name}")
        };
        if !workspace.visible_child(&resource) {
            continue;
        }
        let kind = match workspace.entry_type(&resource, entry.file_type())? {
            FileType::Directory => "directory",
            FileType::RegularFile => "file",
            FileType::Symlink => "symlink",
            _ => "other",
        };
        kept.insert(name.to_owned(), kind);
        if kept.len() > limit + 1 {
            kept.pop_last();
        }
    }
    let mut entries = Vec::new();
    let mut after = None;
    let mut truncated = false;
    // Include room for the envelope, root path and cursor even with JSON escapes.
    let mut budget =
        MAX_PAGE_BYTES.saturating_sub(serde_json::to_vec(&path).expect("path serializes").len());
    for (name, kind) in kept {
        let item = json!({"name": name, "kind": kind});
        let len = serde_json::to_vec(&item).expect("entry serializes").len() + 1;
        if entries.len() == limit || len > budget {
            truncated = true;
            break;
        }
        budget -= len;
        after = Some(name);
        entries.push(item);
    }
    Ok(
        json!({"path":path,"entries":entries,"next_after":after.filter(|_| truncated),
        "skipped_non_utf8":skipped_non_utf8}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeliveryPage {
    path: String,
    names: Vec<String>,
}

pub(crate) fn check_delivery(params: Option<Value>) -> Result<Value, Error> {
    let page: DeliveryPage =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    let path = normalize(&page.path)?;
    if path != page.path || page.names.len() > 16 {
        return Err(bad_params());
    }
    let workspace = Workspace::open_listing()?;
    workspace.check_listing_scope(&path, page.names.len())?;
    let deny = || {
        Error::new(
            "permission_denied",
            "Workspace policy no longer permits the listing.",
        )
    };
    let directory = workspace.readable_directory(&path)?;
    for name in page.names {
        if name.is_empty() || name.len() > 255 || name.contains('/') || name == "." {
            return Err(bad_params());
        }
        let entry = if path == "." {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        if normalize(&entry)? != entry || !workspace.visible_child(&entry) {
            return Err(deny());
        }
        // A listing includes symlink names as metadata, never their targets.
        use rustix::fs::{self, Mode, OFlags, ResolveFlags};
        fs::openat2(
            &directory,
            &name,
            OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
        )
        .map_err(denied)?;
    }
    Ok(json!({"checked": true}))
}
