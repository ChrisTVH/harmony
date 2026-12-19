//! One reviewed text file from a separate launcher-selected read-only root.

use harmony_core::{Error, permissions::LocalPolicy, workspace::sensitive_path};
use ring::rand::{SecureRandom, SystemRandom};
use rustix::fs::{self, FileType, Mode, OFlags, ResolveFlags};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    path::{Component, Path, PathBuf},
};

const LIMIT: usize = 8192;

mod attachment;
pub use attachment::ExternalRasterReviews;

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
        self.prepare_review(project, input, None)
            .map(|(preview, _)| preview)
    }

    /// Prepare a sealed-copy input against the exact directory opened for the
    /// external operation, not merely a matching pathname.
    pub fn prepare_copy(
        &mut self,
        project: &Path,
        relative: &str,
        directory: &CheckedDirectory,
    ) -> Result<(Value, usize), Error> {
        self.prepare_review(project, Some(json!({ "path": relative })), Some(directory))
    }

    fn prepare_review(
        &mut self,
        project: &Path,
        input: Option<Value>,
        expected: Option<&CheckedDirectory>,
    ) -> Result<(Value, usize), Error> {
        self.clear();
        let (file, root, descriptor) = resolve(project, input, None, false)?;
        if expected.is_some_and(|directory| {
            root != directory.root() || descriptor.directory_identity() != directory.identity()
        }) {
            return Err(stale());
        }
        let (identity, size) = descriptor.snapshot(LIMIT)?;
        let mut bytes = [0u8; 16];
        SystemRandom::new().fill(&mut bytes).map_err(|_| denied())?;
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let mut preview = json!({ "root": root, "path": file, "approval": token });
        if let Some(directory) = descriptor.directory.as_ref() {
            preview["directory_scope"] = directory.clone();
        }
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
        Ok((preview, size))
    }

    /// The trusted client must obtain operator consent before consuming the ticket.
    pub fn read(&mut self, project: &Path, input: Option<Value>) -> Result<Value, Error> {
        let review = self.0.take().ok_or_else(stale)?;
        if review.project != project {
            return Err(stale());
        }
        let (file, _, descriptor) = resolve(project, input, Some(&review), false)?;
        if descriptor.identity(LIMIT)? != review.identity {
            return Err(stale());
        }
        let fd = harmony_generic::linux::descriptor::reopen_readable(&descriptor.file, false)
            .map_err(|_| denied())?;
        let input =
            harmony_generic::io::read_bounded(File::from(fd), LIMIT).map_err(|_| denied())?;
        if descriptor.identity(LIMIT)? != review.identity {
            return Err(stale());
        }
        if input.exceeded || input.bytes.contains(&0) {
            return Err(text_required());
        }
        let text = String::from_utf8(input.bytes).map_err(|_| text_required())?;
        Ok(json!({ "path": file, "text": text }))
    }
}

struct Descriptor {
    root: fs::Stat,
    standing: Option<Value>,
    directory: Option<Value>,
    project: fs::Stat,
    file: std::os::fd::OwnedFd,
}

impl Descriptor {
    fn directory_identity(&self) -> [u64; 4] {
        [
            self.root.st_dev,
            self.root.st_ino,
            self.project.st_dev,
            self.project.st_ino,
        ]
    }

    fn identity(&self, limit: usize) -> Result<String, Error> {
        self.snapshot(limit).map(|(identity, _)| identity)
    }

    fn snapshot(&self, limit: usize) -> Result<(String, usize), Error> {
        let stat = fs::fstat(&self.file).map_err(|_| stale())?;
        let size = usize::try_from(stat.st_size).map_err(|_| text_required())?;
        if size > limit {
            return Err(stale());
        }
        Ok((
            format!(
                "{}:{}:{}:{}:{}:{}:{}:{}:{}:{}:{}",
                self.project.st_dev,
                self.project.st_ino,
                self.root.st_dev,
                self.root.st_ino,
                stat.st_dev,
                stat.st_ino,
                stat.st_size,
                stat.st_mtime,
                stat.st_mtime_nsec,
                stat.st_ctime,
                stat.st_ctime_nsec
            ),
            size,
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
        "The external file scope is unavailable or not authorized.",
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
    raster: bool,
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

    let scope = checked_directory(project)?;
    let root = scope.root;
    let absolute = root.join(relative);
    if raster {
        let home = PathBuf::from(std::env::var_os("HOME").ok_or_else(denied)?)
            .canonicalize()
            .map_err(|_| denied())?;
        if !root.starts_with(home) {
            return Err(denied());
        }
    }
    if review.is_some_and(|entry| entry.file != absolute) {
        return Err(stale());
    }
    let mut paths = vec![root.to_str().ok_or_else(denied)?];
    for path in absolute.ancestors().take_while(|path| *path != root) {
        paths.push(path.to_str().ok_or_else(denied)?);
    }
    scope.policy.reviewed("read", &paths)?;
    let standing = if raster {
        scope.policy.reviewed("view", &paths)?;
        None
    } else {
        scope
            .policy
            .external_standing_scope(project, paths[0], &paths)
    };
    let descriptor = fs::openat2(
        &scope.parent,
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
        || info.st_size as u64
            > if raster {
                crate::raster::SOURCE_CAP
            } else {
                LIMIT as u64
            }
    {
        return Err(denied());
    }
    Ok((
        absolute,
        root,
        Descriptor {
            root: scope.root_info,
            standing,
            directory: scope.directory,
            project: scope.project_info,
            file: descriptor,
        },
    ))
}

/// Current physical project and external-directory authority, independent of
/// a concrete operation. This value cannot approve a file or a command.
pub struct CheckedDirectory {
    root: PathBuf,
    parent: std::os::fd::OwnedFd,
    root_info: fs::Stat,
    project_info: fs::Stat,
    directory: Option<Value>,
    policy: LocalPolicy,
}

impl CheckedDirectory {
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn identity(&self) -> [u64; 4] {
        [
            self.root_info.st_dev,
            self.root_info.st_ino,
            self.project_info.st_dev,
            self.project_info.st_ino,
        ]
    }

    pub fn review_scope(&self) -> Option<&Value> {
        self.directory.as_ref()
    }
}

pub fn checked_directory(project: &Path) -> Result<CheckedDirectory, Error> {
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
    policy.reviewed("external_directory", &[root_name])?;
    let parent = fs::openat2(
        fs::CWD,
        &root,
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )
    .map_err(|_| denied())?;
    let root_info = fs::fstat(&parent).map_err(|_| denied())?;
    let project_fd = fs::openat2(
        fs::CWD,
        project,
        OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )
    .map_err(|_| denied())?;
    let project_info = fs::fstat(&project_fd).map_err(|_| denied())?;
    let directory = if matches!(
        std::env::var("HARMONY_EXTERNAL_DIRECTORY_PILOT").as_deref(),
        Ok("1")
    ) && !policy.protected_review("external_directory", &[root_name])
    {
        Some(json!({
            "project": project,
            "project_identity": format!("{}:{}", project_info.st_dev, project_info.st_ino),
            "root_identity": format!("{}:{}", root_info.st_dev, root_info.st_ino),
        }))
    } else {
        None
    };
    Ok(CheckedDirectory {
        root,
        parent,
        root_info,
        project_info,
        directory,
        policy,
    })
}
