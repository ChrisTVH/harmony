//! One reviewed text file from a separate launcher-selected read-only root.

use harmony_core::{Error, permissions::LocalPolicy, workspace::sensitive_path};
use ring::rand::{SecureRandom, SystemRandom};
use rustix::fs::{self, FileType, Mode, OFlags, ResolveFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
};

const LIMIT: u64 = 8192;

#[derive(Default)]
pub struct ExternalReviews(Option<Review>);

struct Review {
    token: String,
    file: PathBuf,
    project: PathBuf,
    identity: String,
}

impl ExternalReviews {
    pub fn clear(&mut self) {
        self.0 = None;
    }

    pub fn prepare(&mut self, project: &Path, input: Option<Value>) -> Result<Value, Error> {
        self.clear();
        let (file, root, descriptor) = resolve(project, input, None)?;
        let identity = descriptor.identity()?;
        let mut bytes = [0u8; 16];
        SystemRandom::new().fill(&mut bytes).map_err(|_| denied())?;
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let mut preview = json!({ "root": root, "path": file, "approval": token });
        if let Some(standing) = descriptor.standing.as_ref() {
            preview["standing"] = standing.clone();
            preview["root_identity"] = json!(format!(
                "{}:{}",
                descriptor.root.st_dev, descriptor.root.st_ino
            ));
        }
        self.0 = Some(Review {
            token,
            file,
            project: project.to_owned(),
            identity,
        });
        Ok(preview)
    }

    /// The trusted client must obtain operator consent before consuming the ticket.
    pub fn read(&mut self, project: &Path, input: Option<Value>) -> Result<Value, Error> {
        let review = self.0.take().ok_or_else(stale)?;
        if review.project != project {
            return Err(stale());
        }
        let (file, _, descriptor) = resolve(project, input, Some(&review))?;
        if descriptor.identity()? != review.identity {
            return Err(stale());
        }
        let fd = harmony_generic::io::descriptor::reopen_readable(&descriptor.file, false)
            .map_err(|_| denied())?;
        let mut bytes = Vec::new();
        File::from(fd)
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| denied())?;
        if descriptor.identity()? != review.identity {
            return Err(stale());
        }
        if bytes.len() as u64 > LIMIT || bytes.contains(&0) {
            return Err(text_required());
        }
        let text = String::from_utf8(bytes).map_err(|_| text_required())?;
        Ok(json!({ "path": file, "text": text }))
    }
}

struct Descriptor {
    root: fs::Stat,
    standing: Option<Value>,
    file: std::os::fd::OwnedFd,
}

impl Descriptor {
    fn identity(&self) -> Result<String, Error> {
        let stat = fs::fstat(&self.file).map_err(|_| stale())?;
        Ok(format!(
            "{}:{}:{}:{}:{}:{}:{}:{}:{}",
            self.root.st_dev,
            self.root.st_ino,
            stat.st_dev,
            stat.st_ino,
            stat.st_size,
            stat.st_mtime,
            stat.st_mtime_nsec,
            stat.st_ctime,
            stat.st_ctime_nsec
        ))
    }
}

fn text_required() -> Error {
    Error::new(
        "external_text_required",
        "External Read only accepts bounded plain UTF-8 text.",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    path: String,
    approval: Option<String>,
}

fn denied() -> Error {
    Error::new(
        "external_scope",
        "The external text scope is unavailable or not authorized.",
    )
}

fn stale() -> Error {
    Error::new(
        "external_changed",
        "The external file or its approval is no longer current. Review it again before reading.",
    )
}

fn private(path: &Path) -> bool {
    sensitive_path(path)
        || path
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
}

fn resolve(
    project: &Path,
    input: Option<Value>,
    review: Option<&Review>,
) -> Result<(PathBuf, PathBuf, Descriptor), Error> {
    let params: Input = serde_json::from_value(input.unwrap_or_default()).map_err(|_| denied())?;
    if params.approval.as_deref() != review.map(|entry| entry.token.as_str()) {
        return Err(stale());
    }
    let relative = Path::new(&params.path);
    if params.path.is_empty()
        || params.path.len() > 4096
        || params.path.chars().any(char::is_control)
        || params
            .path
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
        || !relative
            .components()
            .all(|item| matches!(item, Component::Normal(_)))
        || private(relative)
    {
        return Err(denied());
    }

    let policy = LocalPolicy::load()?.without_saved();
    if !policy.is_named() {
        return Err(denied());
    }
    let root = PathBuf::from(std::env::var_os("HARMONY_EXTERNAL_READ_ROOT").ok_or_else(denied)?);
    let home = PathBuf::from(std::env::var_os("HOME").ok_or_else(denied)?)
        .canonicalize()
        .map_err(|_| denied())?;
    if !root.is_absolute()
        || root.as_os_str().len() > 2048
        || root.canonicalize().ok().as_deref().map(Path::as_os_str) != Some(root.as_os_str())
        || home.starts_with(&root)
        || root.starts_with(project)
        || project.starts_with(&root)
        || private(&root)
        || ["/proc", "/sys", "/dev", "/run"]
            .iter()
            .any(|base| root.starts_with(base))
    {
        return Err(denied());
    }
    let root_name = root
        .to_str()
        .filter(|name| !name.chars().any(char::is_control))
        .ok_or_else(denied)?;
    let absolute = root.join(relative);
    if review.is_some_and(|entry| entry.file != absolute) {
        return Err(stale());
    }
    policy.reviewed("external_directory", &[root_name])?;
    let mut read_paths = vec![root_name];
    for path in absolute.ancestors().take_while(|path| *path != root) {
        read_paths.push(path.to_str().ok_or_else(denied)?);
    }
    policy.reviewed("read", &read_paths)?;
    let standing = policy.external_standing_scope(project, root_name, &read_paths);

    let parent = fs::openat2(
        fs::CWD,
        &root,
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )
    .map_err(|_| denied())?;
    let root_info = fs::fstat(&parent).map_err(|_| denied())?;
    let descriptor = fs::openat2(
        &parent,
        relative,
        OFlags::PATH | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
    )
    .map_err(|_| denied())?;
    let info = fs::fstat(&descriptor).map_err(|_| denied())?;
    if FileType::from_raw_mode(info.st_mode) != FileType::RegularFile
        || info.st_nlink != 1
        || info.st_size < 0
        || info.st_size as u64 > LIMIT
    {
        return Err(denied());
    }
    Ok((
        absolute,
        root,
        Descriptor {
            root: root_info,
            standing,
            file: descriptor,
        },
    ))
}
