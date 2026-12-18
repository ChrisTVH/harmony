use std::{
    fs::File,
    path::{Component, Path},
};

use harmony_core::{
    Error,
    permissions::{Effect, LocalPolicy, SecondaryLimits},
};
use rustix::{
    fs::{FileType, Mode, OFlags, ResolveFlags, fstat, open as open_root, openat2},
    io::Errno,
};

pub(super) fn open_file_error() -> Error {
    Error::new("read_failed", "Could not read the workspace file.")
}

pub(super) fn open_file(path: &str, visual: bool) -> Result<File, Error> {
    open(path, false, visual, None).map(|(file, _)| file)
}

pub(super) fn review_file(path: &str, visual: bool) -> Result<(File, String), Error> {
    open(path, true, visual, None)
}

pub(super) fn open_delegated(
    path: &str,
    agent: &str,
    limits: Option<&SecondaryLimits>,
) -> Result<File, Error> {
    open(path, false, false, Some((agent, limits))).map(|(file, _)| file)
}

pub(super) fn open_delegated_image(
    path: &str,
    agent: &str,
    limits: &SecondaryLimits,
) -> Result<File, Error> {
    open(path, false, true, Some((agent, Some(limits)))).map(|(file, _)| file)
}

fn open(
    path: &str,
    review: bool,
    visual: bool,
    delegated: Option<(&str, Option<&SecondaryLimits>)>,
) -> Result<(File, String), Error> {
    let path = Path::new(path);
    let resource = checked_resource(path)?;
    let policy = LocalPolicy::load_workspace(None)?;
    let policy = if let Some((agent, limits)) = delegated {
        let policy = policy.without_saved();
        if !policy.is_named() {
            return Err(Error::new(
                "permission_denied",
                "Delegation requires a named primary profile.",
            ));
        }
        policy.reviewed("delegate", &[agent])?;
        if let Some(limits) = limits
            && policy.secondary_effect("delegate", &[agent], limits) == Effect::Deny
        {
            return Err(Error::new(
                "permission_denied",
                "Delegation is blocked by the local permission policy.",
            ));
        }
        policy
    } else {
        policy
    };
    if review {
        if policy.read_review_effect(&resource, visual)? != Effect::Ask {
            return Err(Error::new(
                "read_review_not_required",
                "An exact file review is not required by policy.",
            ));
        }
    } else if let Some((_, Some(limits))) = delegated {
        policy.secondary_workspace_path("read", &resource, limits)?;
        if visual {
            policy.secondary_workspace_path("view", &resource, limits)?;
        }
    } else {
        policy.workspace_path("read", &resource)?;
        if visual {
            policy.workspace_path("view", &resource)?;
        }
    }
    let root = open_root(
        ".",
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| open_file_error())?;
    // Inspect the pinned inode before opening it for data. No FIFO or device is opened for I/O.
    let inode = openat2(
        &root,
        path,
        OFlags::PATH | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
    )
    .map_err(|e| match e {
        Errno::NOENT | Errno::NOTDIR => Error::new("file_not_found", "Workspace file not found."),
        Errno::LOOP | Errno::XDEV | Errno::AGAIN => Error::new(
            "unsafe_path",
            "Path must stay within the workspace without symlinks or mount crossings.",
        ),
        Errno::NOSYS => Error::new("read_unavailable", "Workspace read requires Linux openat2."),
        _ => open_file_error(),
    })?;
    let stat = fstat(&inode).map_err(|_| open_file_error())?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err(Error::new(
            "not_regular_file",
            "The path is not a regular file. Read does not list directories.",
        ));
    }
    if stat.st_nlink != 1 {
        return Err(Error::new(
            "unsafe_path",
            "Workspace read does not open hard-linked files.",
        ));
    }
    harmony_generic::linux::descriptor::reopen_readable(&inode, false)
        .map(|fd| (File::from(fd), resource))
        .map_err(|_| open_file_error())
}

fn checked_resource(path: &Path) -> Result<String, Error> {
    if path.as_os_str().is_empty()
        || path.as_os_str().len() > 4096
        || !path
            .components()
            .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
        || path
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(super::invalid(
            "Use a relative workspace path without parent components or .git.",
        ));
    }
    if harmony_core::workspace::sensitive_path(path) {
        return Err(Error::new(
            "sensitive_path",
            "Workspace policy blocks this file.",
        ));
    }
    Ok(resource_name(path))
}

pub(super) fn authorize_delivery(path: &str, visual: bool, reviewed: bool) -> Result<(), Error> {
    let resource = checked_resource(Path::new(path))?;
    let policy = LocalPolicy::load_workspace(None)?;
    if reviewed {
        policy.read_review_effect(&resource, visual)?;
    } else {
        policy.workspace_path("read", &resource)?;
        if visual {
            policy.workspace_path("view", &resource)?;
        }
    }
    Ok(())
}

fn resource_name(path: &Path) -> String {
    let resource = path
        .components()
        .filter_map(|part| match part {
            Component::Normal(value) => value.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if resource.is_empty() {
        ".".to_owned()
    } else {
        resource
    }
}

pub(super) fn check_implicit_view(path: &str) -> Result<(), Error> {
    LocalPolicy::load_workspace(None)?.workspace_path("view", &resource_name(Path::new(path)))
}
