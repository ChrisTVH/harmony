//! Resolve a launcher-attested workspace without starting the backend in it.
use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy, SecondaryLimits},
};
use rustix::{
    fd::OwnedFd,
    fs::{self, Mode, OFlags, ResolveFlags},
};
use serde::Deserialize;
use std::{
    ffi::OsStr,
    path::{Component, Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    cwd: PathBuf,
    dev: String,
    ino: String,
    cwd_dev: String,
    cwd_ino: String,
    #[serde(default)]
    secondary_list: Option<SecondaryList>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SecondaryList {
    pub(crate) agent: String,
    pub(crate) limits: SecondaryLimits,
    pub(crate) directories: Vec<String>,
    #[serde(default)]
    pub(crate) recursive: bool,
}

fn invalid() -> Error {
    Error::new(
        "workspace_required",
        "The attested discovery workspace is unavailable.",
    )
}

fn public_absolute(path: &Path) -> bool {
    path.is_absolute()
        && !harmony_core::workspace::sensitive_path(path)
        && path.components().all(|part| match part {
            Component::RootDir => true,
            Component::Normal(name) => !name.eq_ignore_ascii_case(".git"),
            _ => false,
        })
}

fn verify(fd: &OwnedFd, dev: &str, ino: &str) -> Result<(), Error> {
    let stat = fs::fstat(fd).map_err(|_| invalid())?;
    if stat.st_dev.to_string() == dev && stat.st_ino.to_string() == ino {
        Ok(())
    } else {
        Err(invalid())
    }
}

pub(crate) fn open(
    raw: &OsStr,
    allowed_secondary_mode: Option<bool>,
) -> Result<(OwnedFd, LocalPolicy, Option<SecondaryList>), Error> {
    let raw = raw
        .to_str()
        .filter(|raw| raw.len() <= 32 * 1024)
        .ok_or_else(invalid)?;
    let scope: Scope = serde_json::from_str(raw).map_err(|_| invalid())?;
    if let Some(child) = &scope.secondary_list
        && (allowed_secondary_mode != Some(child.recursive)
            || child.agent.is_empty()
            || child.agent.len() > 48
            || !child
                .agent
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            || child.directories.is_empty()
            || child.directories.len() > 32
            || child.directories.iter().any(|path| {
                path.len() > 512
                    || (child.recursive
                        && path != "."
                        && path.split('/').any(|part| part.starts_with('.')))
                    || path.chars().any(char::is_control)
                    || crate::linux::normalize(path).as_ref().ok() != Some(path)
            }))
    {
        return Err(invalid());
    }
    let root = std::env::var_os("HARMONY_READ_ROOT")
        .map(PathBuf::from)
        .ok_or_else(invalid)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(invalid)?;
    if std::env::current_dir().map_err(|_| invalid())? != Path::new("/")
        || root == Path::new("/")
        || !public_absolute(&root)
        || !public_absolute(&scope.cwd)
        || !home.is_absolute()
        || home
            .canonicalize()
            .map_err(|_| invalid())?
            .starts_with(&root)
    {
        return Err(invalid());
    }
    let relative = scope.cwd.strip_prefix(&root).map_err(|_| invalid())?;
    let flags = OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC;
    let no_links = ResolveFlags::NO_SYMLINKS | ResolveFlags::BENEATH;
    let system = fs::open("/", flags, Mode::empty()).map_err(|_| invalid())?;
    let authorized = fs::openat2(
        &system,
        root.strip_prefix("/").map_err(|_| invalid())?,
        flags,
        Mode::empty(),
        no_links,
    )
    .map_err(|_| invalid())?;
    verify(&authorized, &scope.dev, &scope.ino)?;
    let cwd = if relative.as_os_str().is_empty() {
        authorized
    } else {
        fs::openat2(
            &authorized,
            relative,
            flags,
            Mode::empty(),
            no_links | ResolveFlags::NO_XDEV,
        )
        .map_err(|_| invalid())?
    };
    verify(&cwd, &scope.cwd_dev, &scope.cwd_ino)?;
    let policy = LocalPolicy::load_scoped_workspace(relative)?;
    if let Some(child) = &scope.secondary_list
        && policy.secondary_effect("delegate", &[&child.agent], &child.limits) == Effect::Deny
    {
        return Err(invalid());
    }
    Ok((cwd, policy, scope.secondary_list))
}
