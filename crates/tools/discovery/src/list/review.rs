//! Connection-local review of one exact directory page.
use super::{
    ListReviews,
    engine::{self, Page},
};
use crate::linux::{Workspace, bad_params, denied};
use harmony_core::Error;
use rustix::{
    fd::{AsFd, OwnedFd},
    fs,
};
use serde_json::{Value, json};

type Identity = (u64, u64, i64, u64, i64, u64);

fn identity(fd: impl AsFd) -> Result<Identity, Error> {
    let s = fs::fstat(fd).map_err(denied)?;
    // Stat field widths differ across Linux targets.
    #[allow(clippy::unnecessary_cast)]
    Ok((
        s.st_dev as u64,
        s.st_ino as u64,
        s.st_mtime as i64,
        s.st_mtime_nsec as u64,
        s.st_ctime as i64,
        s.st_ctime_nsec as u64,
    ))
}

pub(super) struct Pending {
    id: String,
    page: Page,
    fd: OwnedFd,
    identity: Identity,
    cwd: std::path::PathBuf,
}

fn stale() -> Error {
    Error::new(
        "stale_list_review",
        "The exact directory review is no longer current.",
    )
}

pub(super) fn prepare(reviews: &mut ListReviews, params: Option<Value>) -> Result<Value, Error> {
    reviews.pending = None;
    let page = engine::parse(params)?;
    let workspace = Workspace::open()?;
    let fd = workspace.review_directory(&page.path)?;
    let identity = identity(&fd)?;
    let cwd = std::env::current_dir().map_err(|_| stale())?;
    reviews.counter = reviews.counter.checked_add(1).ok_or_else(stale)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| stale())?
        .as_nanos();
    let id = format!("{:x}-{now:x}-{}", std::process::id(), reviews.counter);
    let review_required = workspace.protected_review(&page.path);
    let mut result = json!({"review_id":id,"path":page.path,"workspace":cwd,
        "after":page.after,"limit":page.limit,"review_required":review_required});
    if !review_required && let Some(standing) = workspace.standing_scope(&page.path) {
        result["standing"] = standing;
    }
    reviews.pending = Some(Pending {
        id,
        page,
        fd,
        identity,
        cwd,
    });
    Ok(result)
}

pub(super) fn approve(reviews: &mut ListReviews, params: Option<Value>) -> Result<Value, Error> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Approval {
        review_id: String,
    }
    let pending = reviews.pending.take().ok_or_else(stale)?;
    let approval: Approval =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    if approval.review_id != pending.id
        || std::env::current_dir().map_err(|_| stale())? != pending.cwd
    {
        return Err(stale());
    }
    let workspace = Workspace::open()?;
    let path = pending.page.path.clone();
    let current = workspace.review_directory(&path)?;
    if identity(&current)? != pending.identity || identity(&pending.fd)? != pending.identity {
        return Err(stale());
    }
    let dir = fs::Dir::read_from(&current).map_err(denied)?;
    let result = engine::enumerate(&workspace, pending.page, dir)?;
    let named = workspace.review_directory(&path)?;
    if identity(&named)? != pending.identity || identity(&current)? != pending.identity {
        return Err(stale());
    }
    Ok(result)
}
