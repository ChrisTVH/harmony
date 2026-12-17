use crate::linux::{MAX_PATH, Workspace, bad_params, denied};
use globset::{GlobBuilder, GlobMatcher};
use harmony_core::Error;
use harmony_generic::io::read_bounded;
use ignore::{
    Match,
    gitignore::{Gitignore, GitignoreBuilder},
};
use rustix::fs::FileType;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Instant,
};

pub(crate) fn pattern(glob: &str) -> Result<(GlobMatcher, bool), Error> {
    if glob.is_empty() || glob.len() > 1024 || glob.starts_with('/') {
        return Err(bad_params());
    }
    let matcher = GlobBuilder::new(glob)
        .literal_separator(true)
        .build()
        .map_err(|_| Error::new("invalid_pattern", "Invalid workspace glob pattern."))?
        .compile_matcher();
    Ok((matcher, glob.contains('/')))
}

pub(crate) fn matches(pattern: &(GlobMatcher, bool), base: &str, path: &str) -> bool {
    let text = if pattern.1 && base != "." {
        path.strip_prefix(base)
            .and_then(|p| p.strip_prefix('/'))
            .unwrap_or(path)
    } else if pattern.1 {
        path
    } else {
        path.rsplit('/').next().unwrap_or(path)
    };
    pattern.0.is_match(text)
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Truncation {
    ResultLimit,
    ResponseBytes,
    ScanBytes,
    EntryLimit,
    DepthLimit,
    Deadline,
}

pub(crate) type Progress = Result<Option<Truncation>, Error>;

pub(crate) fn response(mut fields: Value, reason: Option<Truncation>) -> Value {
    fields["truncated"] = json!(reason.is_some());
    if let Some(reason) = reason {
        fields["truncation_reason"] = json!(reason);
    }
    fields
}

pub(crate) struct Results {
    pub(crate) items: Vec<Value>,
    bytes: usize,
    limit: usize,
}

impl Results {
    pub(crate) fn new(limit: usize) -> Result<Self, Error> {
        if !(1..=500).contains(&limit) {
            return Err(bad_params());
        }
        Ok(Self {
            items: Vec::new(),
            bytes: 0,
            limit,
        })
    }

    pub(crate) fn add(&mut self, item: Value) -> Option<Truncation> {
        if self.items.len() == self.limit {
            return Some(Truncation::ResultLimit);
        }
        self.bytes += serde_json::to_vec(&item).expect("item serializes").len() + 1;
        if self.bytes > 48 * 1024 {
            return Some(Truncation::ResponseBytes);
        }
        self.items.push(item);
        None
    }
}

fn child(dir: &str, name: &str) -> String {
    if dir == "." {
        name.into()
    } else {
        format!("{dir}/{name}")
    }
}

struct Walk<'a> {
    workspace: &'a Workspace,
    rules: Vec<Gitignore>,
    hidden: bool,
    count: usize,
    deadline: Instant,
}

impl Walk<'_> {
    fn limit(&self) -> Option<Truncation> {
        if self.count > 100_000 {
            Some(Truncation::EntryLimit)
        } else if Instant::now() >= self.deadline {
            Some(Truncation::Deadline)
        } else {
            None
        }
    }

    fn permitted(&self, path: &str, directory: bool) -> bool {
        let path = Path::new("/workspace").join(path);
        for rule in self.rules.iter().rev() {
            match rule.matched(&path, directory) {
                Match::Ignore(_) => return false,
                Match::Whitelist(_) => return true,
                Match::None => {}
            }
        }
        true
    }

    fn push_rule(&mut self, dir: &str) -> Result<(), Error> {
        let path = child(dir, ".gitignore");
        let Some(file) = self.workspace.ignore_file(&path)? else {
            return Ok(());
        };
        let invalid_ignore = || {
            Error::new(
                "invalid_ignore",
                "A workspace .gitignore could not be read within its limits.",
            )
        };
        let loaded = read_bounded(file, 64 * 1024).map_err(|_| invalid_ignore())?;
        if loaded.exceeded {
            return Err(invalid_ignore());
        }
        let content = std::str::from_utf8(&loaded.bytes).map_err(|_| invalid_ignore())?;
        let mut builder = GitignoreBuilder::new(Path::new("/workspace").join(dir));
        for line in content.trim_start_matches('\u{feff}').lines() {
            builder
                .add_line(None::<PathBuf>, line)
                .map_err(|_| invalid_ignore())?;
        }
        self.rules
            .push(builder.build().map_err(|_| invalid_ignore())?);
        Ok(())
    }

    fn directory(
        &mut self,
        dir: &str,
        depth: usize,
        visit: &mut impl FnMut(&str) -> Progress,
    ) -> Progress {
        if depth >= 64 {
            return Ok(Some(Truncation::DepthLimit));
        }
        if let Some(reason) = self.limit() {
            return Ok(Some(reason));
        }
        let restore = self.rules.len();
        let result = self.directory_inner(dir, depth, visit);
        self.rules.truncate(restore);
        result
    }

    fn directory_inner(
        &mut self,
        dir: &str,
        depth: usize,
        visit: &mut impl FnMut(&str) -> Progress,
    ) -> Progress {
        let mut entries = Vec::new();
        let directory = self.workspace.directory(dir)?;
        self.push_rule(dir)?;
        for entry in directory {
            self.count += 1;
            if let Some(reason) = self.limit() {
                return Ok(Some(reason));
            }
            let entry = entry.map_err(denied)?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if matches!(name, "." | "..")
                || name.eq_ignore_ascii_case(".git")
                || harmony_core::workspace::sensitive_component(name)
                || (!self.hidden && name.starts_with('.'))
            {
                continue;
            }
            let path = child(dir, name);
            if path.len() > MAX_PATH || !self.workspace.visible_child(&path) {
                continue;
            }
            let kind = match self.workspace.entry_type(&path, entry.file_type()) {
                Ok(kind) => kind,
                Err(error) if matches!(error.code, "unsafe_path" | "path_not_found") => continue,
                Err(error) => return Err(error),
            };
            if matches!(kind, FileType::Directory | FileType::RegularFile)
                && self.permitted(&path, kind == FileType::Directory)
            {
                entries.push((name.to_owned(), kind));
            }
        }
        entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, kind) in entries {
            let path = child(dir, &name);
            if let Some(reason) = self.limit() {
                return Ok(Some(reason));
            }
            if kind == FileType::Directory {
                match self.directory(&path, depth + 1, visit) {
                    Ok(None) => {}
                    Ok(Some(reason)) => return Ok(Some(reason)),
                    Err(error) if matches!(error.code, "unsafe_path" | "path_not_found") => {}
                    // Do not search an unfiltered subtree when the child cannot inspect its rules.
                    Err(error)
                        if self.workspace.is_secondary_search()
                            && error.code == "ignore_policy_unavailable" => {}
                    Err(error) => return Err(error),
                }
            } else if let Some(reason) = visit(&path)? {
                return Ok(Some(reason));
            }
        }
        Ok(None)
    }
}

pub(crate) fn files(
    workspace: &Workspace,
    base: &str,
    hidden: bool,
    deadline: Instant,
    mut visit: impl FnMut(&str) -> Progress,
) -> Progress {
    let mut walk = Walk {
        workspace,
        rules: Vec::new(),
        hidden,
        count: 0,
        deadline,
    };
    if base != "." {
        for index in std::iter::once(0).chain(base.match_indices('/').map(|(i, _)| i)) {
            if let Some(reason) = walk.limit() {
                return Ok(Some(reason));
            }
            let parent = if index == 0 { "." } else { &base[..index] };
            walk.push_rule(parent)?;
            let rest = if index == 0 { base } else { &base[index + 1..] };
            let path = child(
                parent,
                rest.split('/').next().expect("a normalized component"),
            );
            if !walk.permitted(&path, true) {
                return Ok(None);
            }
        }
    }
    walk.directory(base, 0, &mut visit)
}

fn secondary_unavailable() -> Error {
    Error::new(
        "permission_denied",
        "The saved search result is no longer available.",
    )
}

/// Check the ignore chain as well as the directory itself, even for an empty receipt.
pub(crate) fn check_secondary_base(
    workspace: &Workspace,
    base: &str,
    deadline: Instant,
) -> Result<(), Error> {
    workspace.readable_directory(base)?;
    check_secondary_path(workspace, base, base, true, deadline).map(|_| ())
}

/// Reauthorize one returned path; all paths in a receipt share one deadline.
pub(crate) fn check_secondary_result(
    workspace: &Workspace,
    base: &str,
    path: &str,
    deadline: Instant,
) -> Result<(), Error> {
    check_secondary_path(workspace, base, path, false, deadline)?
        .then_some(())
        .ok_or_else(secondary_unavailable)
}

fn check_secondary_path(
    workspace: &Workspace,
    base: &str,
    path: &str,
    is_base: bool,
    deadline: Instant,
) -> Result<bool, Error> {
    let descendant = base == "."
        || path
            .strip_prefix(base)
            .is_some_and(|rest| rest.starts_with('/'));
    let hidden = path != "." && path.split('/').any(|entry| entry.starts_with('.'));
    if (!is_base && (path == "." || !descendant)) || hidden || !workspace.visible(path) {
        return Err(secondary_unavailable());
    }
    let mut walk = Walk {
        workspace,
        rules: Vec::new(),
        hidden: false,
        count: 0,
        deadline,
    };
    if path != "." {
        let mut parent = ".".to_owned();
        let mut parts = path.split('/').peekable();
        while let Some(component) = parts.next() {
            if walk.limit().is_some() {
                return Err(secondary_unavailable());
            }
            walk.push_rule(&parent)?;
            let candidate = child(&parent, component);
            let directory = is_base || parts.peek().is_some();
            if !walk.permitted(&candidate, directory) {
                return Ok(false);
            }
            // Searching requires directory read access inside the approved root,
            // not merely permission to look up a known filename.
            if directory
                && !is_base
                && (base == "."
                    || candidate == base
                    || candidate
                        .strip_prefix(base)
                        .is_some_and(|rest| rest.starts_with('/')))
            {
                workspace.readable_directory(&candidate)?;
            }
            parent = candidate;
        }
    }
    if is_base {
        walk.push_rule(path)?;
    }
    if walk.limit().is_some() {
        return Err(secondary_unavailable());
    }
    Ok(true)
}
