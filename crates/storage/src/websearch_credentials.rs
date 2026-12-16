//! Operator-owned WebSearch credentials; never serialized or exposed as preferences.
use crate::{
    Error, Result,
    location::effective_user,
    preferences::file::{preferences_directory, publish_private_default},
};
use rustix::{fd::OwnedFd, fs, io::Errno};
use serde::Deserialize;
use std::{fs::File, io::Read, os::unix::fs::MetadataExt, path::Path};

const FILE: &str = "websearch-keys.toml";
const TEMPLATE: &str = include_str!("templates/websearch-keys.example.toml");
const LIMIT: usize = 8 * 1024;

/// Intentionally has no Debug, Serialize, or public key fields.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebSearchKeys {
    exa: Option<String>,
    firecrawl: Option<String>,
    parallel: Option<String>,
    tavily: Option<String>,
    tinyfish: Option<String>,
}

impl WebSearchKeys {
    pub fn key(&self, provider: &str) -> Option<&str> {
        match provider {
            "exa" => self.exa.as_deref(),
            "firecrawl" => self.firecrawl.as_deref(),
            "parallel" => self.parallel.as_deref(),
            "tavily" => self.tavily.as_deref(),
            "tinyfish" => self.tinyfish.as_deref(),
            _ => None,
        }
    }
}

fn read(directory: &OwnedFd) -> Result<Option<WebSearchKeys>> {
    let flags =
        fs::OFlags::RDONLY | fs::OFlags::CLOEXEC | fs::OFlags::NOFOLLOW | fs::OFlags::NONBLOCK;
    let file = match fs::openat(directory, FILE, flags, fs::Mode::empty()) {
        Ok(fd) => File::from(fd),
        Err(Errno::NOENT) => return Ok(None),
        Err(_) => return Err(Error::UnsafeLocation),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != effective_user()
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err(Error::UnsafeLocation);
    }
    if metadata.len() > LIMIT as u64 {
        return Err(Error::Limit);
    }
    let mut text = String::new();
    file.take((LIMIT + 1) as u64)
        .read_to_string(&mut text)
        .map_err(|_| Error::InvalidKey)?;
    if text.len() > LIMIT {
        return Err(Error::Limit);
    }
    // Parse errors can contain source lines; never propagate them.
    let parsed: WebSearchKeys = toml::from_str(&text).map_err(|_| Error::InvalidKey)?;
    for provider in ["exa", "firecrawl", "parallel", "tavily", "tinyfish"] {
        if parsed.key(provider).is_some_and(|key| {
            !(8..=1024).contains(&key.len()) || !key.bytes().all(|byte| byte.is_ascii_graphic())
        }) {
            return Err(Error::InvalidKey);
        }
    }
    Ok(Some(parsed))
}

pub fn load_websearch_keys(home: &Path) -> Result<Option<WebSearchKeys>> {
    if !home.is_absolute() {
        return Err(Error::UnsafeLocation);
    }
    match preferences_directory(home, false)? {
        None => Ok(None),
        Some(directory) => read(&directory),
    }
}

/// Write only a commented template, never overwrite any existing path.
pub fn initialize_websearch_keys(home: &Path) -> Result<()> {
    if !home.is_absolute() {
        return Err(Error::UnsafeLocation);
    }
    let directory = preferences_directory(home, true)?.ok_or(Error::UnsafeLocation)?;
    // The publication helper never overwrites. Verify the file that won,
    // without exposing contents or parse diagnostics.
    publish_private_default(&directory, FILE, TEMPLATE)?;
    read(&directory)?.ok_or(Error::UnsafeLocation)?;
    Ok(())
}
