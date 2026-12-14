use crate::linux::{MAX_PATH, Workspace, bad_params, denied};
use globset::{GlobBuilder, GlobMatcher};
use harmony_core::Error;
use harmony_generic::io::read_bounded;
use ignore::{
    Match,
    gitignore::{Gitignore, GitignoreBuilder},
};
use rustix::fs::FileType;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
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

pub(crate) struct Results {
    pub(crate) items: Vec<Value>,
    pub(crate) truncated: bool,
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
            truncated: false,
            bytes: 0,
            limit,
        })
    }

    pub(crate) fn add(&mut self, item: Value) -> bool {
        self.bytes += serde_json::to_vec(&item).expect("item serializes").len() + 1;
        if self.items.len() == self.limit || self.bytes > 48 * 1024 {
            self.truncated = true;
            return false;
        }
        self.items.push(item);
        true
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
    fn room(&self) -> bool {
        self.count < 100_000 && Instant::now() < self.deadline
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
        if !self.workspace.visible(&path) {
            return Err(Error::new(
                "ignore_policy_unavailable",
                "Cannot verify this tree's ignore rules under the local policy.",
            ));
        }
        let file = match self.workspace.regular(&path) {
            Ok(file) => file,
            Err(error)
                if matches!(
                    error.code,
                    "path_not_found" | "unsafe_path" | "not_regular_file"
                ) =>
            {
                return Ok(());
            }
            Err(error) => return Err(error),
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
        visit: &mut impl FnMut(&str) -> Result<bool, Error>,
    ) -> Result<bool, Error> {
        if depth >= 64 || !self.room() {
            return Ok(false);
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
        visit: &mut impl FnMut(&str) -> Result<bool, Error>,
    ) -> Result<bool, Error> {
        let mut entries = Vec::new();
        self.push_rule(dir)?;
        for entry in self.workspace.directory(dir)? {
            self.count += 1;
            if !self.room() {
                return Ok(false);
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
            let kind = entry.file_type();
            if !matches!(kind, FileType::Directory | FileType::RegularFile) {
                continue;
            }
            let path = child(dir, name);
            if path.len() <= MAX_PATH
                && self.workspace.visible(&path)
                && self.permitted(&path, kind == FileType::Directory)
            {
                entries.push((name.to_owned(), kind));
            }
        }
        entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, kind) in entries {
            let path = child(dir, &name);
            if !self.room() {
                return Ok(false);
            }
            if kind == FileType::Directory {
                match self.directory(&path, depth + 1, visit) {
                    Ok(true) => {}
                    Ok(false) => return Ok(false),
                    Err(error) if matches!(error.code, "unsafe_path" | "path_not_found") => {}
                    Err(error) => return Err(error),
                }
            } else if !visit(&path)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

pub(crate) fn files(
    workspace: &Workspace,
    base: &str,
    hidden: bool,
    mut visit: impl FnMut(&str) -> Result<bool, Error>,
) -> Result<bool, Error> {
    let mut walk = Walk {
        workspace,
        rules: Vec::new(),
        hidden,
        count: 0,
        deadline: Instant::now() + Duration::from_secs(2),
    };
    if base != "." {
        for index in std::iter::once(0).chain(base.match_indices('/').map(|(i, _)| i)) {
            let parent = if index == 0 { "." } else { &base[..index] };
            walk.push_rule(parent)?;
            let rest = if index == 0 { base } else { &base[index + 1..] };
            let path = child(
                parent,
                rest.split('/').next().expect("a normalized component"),
            );
            if !walk.permitted(&path, true) {
                return Ok(true);
            }
        }
    }
    walk.directory(base, 0, &mut visit)
}
