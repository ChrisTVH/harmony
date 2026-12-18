//! Private, descriptor-relative reads and atomic first-run initialization.
use rustix::{fd::OwnedFd, fs, io::Errno};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use super::{
    diagnostic::PreferenceDiagnostic,
    schema::{Preferences, parse},
};
use crate::location::effective_user;

pub(super) const MAX_BYTES: usize = 16 * 1024;
pub(super) const FILE_NAME: &str = "preferences.toml";
const TEMPLATE: &str = include_str!("../templates/preferences.default.toml");

fn trusted_directory(directory: &OwnedFd) -> io::Result<()> {
    let stat = fs::fstat(directory)?;
    if stat.st_uid != effective_user() || stat.st_mode & 0o022 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub(crate) fn preferences_directory(home: &Path, create: bool) -> io::Result<Option<OwnedFd>> {
    let flags =
        fs::OFlags::RDONLY | fs::OFlags::DIRECTORY | fs::OFlags::CLOEXEC | fs::OFlags::NOFOLLOW;
    let mut directory = fs::openat2(
        fs::CWD,
        home,
        flags,
        fs::Mode::empty(),
        fs::ResolveFlags::NO_SYMLINKS,
    )?;
    trusted_directory(&directory)?;
    for component in [".pi", "harmony"] {
        directory = match fs::openat(&directory, component, flags, fs::Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) if !create => return Ok(None),
            Err(Errno::NOENT) => {
                match fs::mkdirat(
                    &directory,
                    component,
                    fs::Mode::RUSR | fs::Mode::WUSR | fs::Mode::XUSR,
                ) {
                    Ok(()) | Err(Errno::EXIST) => (),
                    Err(error) => return Err(error.into()),
                }
                fs::openat(&directory, component, flags, fs::Mode::empty())?
            }
            Err(error) => return Err(error.into()),
        };
        trusted_directory(&directory)?;
    }
    Ok(Some(directory))
}

pub(super) fn create_default(directory: &OwnedFd) -> io::Result<()> {
    publish_private_default(directory, FILE_NAME, TEMPLATE)
}

pub(crate) fn publish_private_default(
    directory: &OwnedFd,
    name: &str,
    template: &str,
) -> io::Result<()> {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_nanos();
    let temporary = format!(".harmony-{}-{nonce}.tmp", std::process::id());
    let file = fs::openat(
        directory,
        temporary.as_str(),
        fs::OFlags::WRONLY
            | fs::OFlags::CREATE
            | fs::OFlags::EXCL
            | fs::OFlags::CLOEXEC
            | fs::OFlags::NOFOLLOW,
        fs::Mode::RUSR | fs::Mode::WUSR,
    )?;
    let publish = (|| -> io::Result<()> {
        let mut file = File::from(file);
        file.write_all(template.as_bytes())?;
        file.sync_all()?;
        match fs::renameat_with(
            directory,
            temporary.as_str(),
            directory,
            name,
            fs::RenameFlags::NOREPLACE,
        ) {
            Ok(()) => fs::fsync(directory).map_err(Into::into),
            // A concurrent initializer or user edit won. Read that file instead.
            Err(Errno::EXIST) => Ok(()),
            Err(error) => Err(error.into()),
        }
    })();
    let cleaned = fs::unlinkat(directory, temporary.as_str(), fs::AtFlags::empty());
    publish?;
    match cleaned {
        Ok(()) | Err(Errno::NOENT) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn revision(metadata: &std::fs::Metadata) -> String {
    format!(
        "{:x}:{:x}:{:x}:{:x}:{:x}:{:x}:{:x}",
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec()
    )
}

pub(super) fn read_text(
    directory: &OwnedFd,
    for_edit: bool,
) -> Result<Option<(String, String)>, PreferenceDiagnostic> {
    let flags =
        fs::OFlags::RDONLY | fs::OFlags::CLOEXEC | fs::OFlags::NOFOLLOW | fs::OFlags::NONBLOCK;
    let file = match fs::openat(directory, FILE_NAME, flags, fs::Mode::empty()) {
        Ok(file) => File::from(file),
        Err(Errno::NOENT) => return Ok(None),
        Err(error) => return Err(io::Error::from(error).into()),
    };
    let metadata = file.metadata()?;
    let limit = MAX_BYTES as u64;
    if !metadata.is_file()
        || metadata.uid() != effective_user()
        || metadata.mode() & 0o022 != 0
        || (for_edit && metadata.mode() & 0o200 == 0)
        || metadata.nlink() != 1
    {
        return Err(PreferenceDiagnostic::code("unsafe_location"));
    }
    if metadata.len() > limit {
        return Err(PreferenceDiagnostic::code("size"));
    }
    let mut text = String::new();
    (&file)
        .take(limit + 1)
        .read_to_string(&mut text)
        .map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidData {
                PreferenceDiagnostic::code("encoding")
            } else {
                error.into()
            }
        })?;
    if text.len() > MAX_BYTES {
        return Err(PreferenceDiagnostic::code("size"));
    }
    let stamp = revision(&metadata);
    if revision(&file.metadata()?) != stamp || text.len() as u64 != metadata.len() {
        return Err(PreferenceDiagnostic::code("changed"));
    }
    Ok(Some((text, stamp)))
}

pub(super) fn read_file(directory: &OwnedFd) -> Result<Option<Preferences>, PreferenceDiagnostic> {
    read_text(directory, false)?
        .map(|(text, _)| parse(&text))
        .transpose()
}

pub(super) fn replace_file(
    directory: &OwnedFd,
    stamp: &str,
    text: &str,
) -> Result<(), PreferenceDiagnostic> {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_nanos();
    let temp = format!(".preferences-{}-{nonce}.tmp", std::process::id());
    let fd = fs::openat(
        directory,
        temp.as_str(),
        fs::OFlags::WRONLY
            | fs::OFlags::CREATE
            | fs::OFlags::EXCL
            | fs::OFlags::CLOEXEC
            | fs::OFlags::NOFOLLOW,
        fs::Mode::RUSR | fs::Mode::WUSR,
    )
    .map_err(io::Error::from)?;
    let result = (|| -> Result<(), PreferenceDiagnostic> {
        let mut file = File::from(fd);
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        if read_text(directory, true)?.is_none_or(|(_, current)| current != stamp) {
            return Err(PreferenceDiagnostic::code("changed"));
        }
        fs::renameat(directory, temp.as_str(), directory, FILE_NAME).map_err(io::Error::from)?;
        fs::fsync(directory).map_err(io::Error::from)?;
        Ok(())
    })();
    let _ = fs::unlinkat(directory, temp.as_str(), fs::AtFlags::empty());
    result
}
