use harmony_core::Error;
use rustix::{
    fs::{self, FileType, FlockOperation, Mode, OFlags},
    io::Errno,
    process::geteuid,
};
use std::{
    fs::File,
    io::{Read, Write},
    os::fd::OwnedFd,
    path::{Component, Path},
};

use super::model::{Goal, MAX_GOALS, RECORD_LIMIT};

const DIR: Mode = Mode::from_bits_truncate(0o700);
const FILE: Mode = Mode::from_bits_truncate(0o600);
const PENDING: &str = ".pending";
const LOCK: &str = ".lock";
const ARCHIVE: &str = "archive";
const SEQUENCE: &str = ".sequence";
const SEQUENCE_PENDING: &str = ".sequence-pending";

fn unavailable() -> Error {
    Error::new(
        "goal_store",
        "The private goal store is unavailable or unsafe.",
    )
}

fn corrupted() -> Error {
    Error::new(
        "goal_corrupt",
        "A saved goal is invalid. No record was changed.",
    )
}

pub(super) struct Store {
    dir: OwnedFd,
    archive: OwnedFd,
    _lock: OwnedFd,
}

impl Store {
    pub fn open(home: &Path, namespace: &str) -> Result<Self, Error> {
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        if !home.is_absolute()
            || namespace.len() != 64
            || !namespace
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(unavailable());
        }
        let mut dir = fs::open("/", flags, Mode::empty()).map_err(|_| unavailable())?;
        for component in home.components().skip(1) {
            let Component::Normal(name) = component else {
                return Err(unavailable());
            };
            dir = fs::openat(&dir, name, flags, Mode::empty()).map_err(|_| unavailable())?;
        }
        check_dir(&dir, false)?;
        for name in [".pi", "harmony", "goals", "v2", namespace] {
            dir = open_directory(&dir, name, !matches!(name, ".pi" | "harmony"))?;
        }
        let lock = fs::openat(
            &dir,
            LOCK,
            OFlags::RDWR | OFlags::CREATE | file_flags(),
            FILE,
        )
        .map_err(|_| unavailable())?;
        check_file(&lock)?;
        fs::flock(&lock, FlockOperation::NonBlockingLockExclusive).map_err(|err| {
            if err == Errno::WOULDBLOCK {
                Error::new(
                    "goal_busy",
                    "Another goal operation is in progress. Try again.",
                )
            } else {
                unavailable()
            }
        })?;
        let archive = open_directory(&dir, ARCHIVE, true)?;
        Ok(Self {
            dir,
            archive,
            _lock: lock,
        })
    }

    pub fn ids(&self) -> Result<Vec<u32>, Error> {
        let entries = fs::Dir::read_from(&self.dir).map_err(|_| unavailable())?;
        let mut ids = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|_| unavailable())?;
            let name = entry.file_name().to_str().map_err(|_| corrupted())?;
            if [
                ".",
                "..",
                LOCK,
                PENDING,
                ARCHIVE,
                SEQUENCE,
                SEQUENCE_PENDING,
            ]
            .contains(&name)
            {
                continue;
            }
            let id: u32 = name
                .strip_suffix(".json")
                .and_then(|stem| stem.parse().ok())
                .ok_or_else(corrupted)?;
            if id == 0 || filename(id) != name || ids.len() >= MAX_GOALS {
                return Err(corrupted());
            }
            ids.push(id);
        }
        ids.sort_unstable();
        Ok(ids)
    }

    pub fn load(&self, id: u32) -> Result<Goal, Error> {
        read_goal(&self.dir, id)
    }

    pub fn inspect(&self, id: u32) -> Result<(Goal, bool), Error> {
        match self.load(id) {
            Err(error) if error.code == "goal_not_found" => {
                let goal = read_goal(&self.archive, id)?;
                if goal.state.active() {
                    return Err(corrupted());
                }
                Ok((goal, true))
            }
            result => result.map(|goal| (goal, false)),
        }
    }

    pub fn reserve_id(&self) -> Result<u32, Error> {
        let ids = self.ids()?;
        if ids.len() >= MAX_GOALS {
            return Err(Error::new(
                "goal_limit",
                "This project and profile have 64 unarchived goals. Archive a closed goal to make room.",
            ));
        }
        let latest = match read_bounded(&self.dir, SEQUENCE, 10) {
            Ok(bytes) => {
                let text = std::str::from_utf8(&bytes).map_err(|_| corrupted())?;
                let number: u32 = text.parse().map_err(|_| corrupted())?;
                if number == 0
                    || number.to_string() != text
                    || ids.last().is_some_and(|id| *id > number)
                {
                    return Err(corrupted());
                }
                number
            }
            Err(error) if error.code == "goal_not_found" => {
                let archive_has_records = fs::Dir::read_from(&self.archive)
                    .map_err(|_| corrupted())?
                    .any(|entry| {
                        entry.map_or(true, |entry| {
                            !matches!(entry.file_name().to_bytes(), b"." | b"..")
                        })
                    });
                if !ids.is_empty() || archive_has_records {
                    return Err(corrupted());
                }
                0
            }
            Err(error) => return Err(error),
        };
        let next = latest
            .checked_add(1)
            .ok_or_else(|| Error::new("goal_limit", "The goal ID range is exhausted."))?;
        match self.inspect(next) {
            Err(error) if error.code == "goal_not_found" => (),
            _ => return Err(corrupted()),
        }
        stage_file(&self.dir, SEQUENCE_PENDING, next.to_string().as_bytes())?;
        fs::renameat(&self.dir, SEQUENCE_PENDING, &self.dir, SEQUENCE)
            .map_err(|_| unavailable())?;
        fs::fsync(&self.dir).map_err(|_| unavailable())?;
        Ok(next)
    }

    pub fn archive(&self, id: u32) -> Result<(), Error> {
        let name = filename(id);
        fs::renameat_with(
            &self.dir,
            &name,
            &self.archive,
            &name,
            fs::RenameFlags::NOREPLACE,
        )
        .map_err(|_| unavailable())?;
        fs::fsync(&self.archive)
            .and_then(|_| fs::fsync(&self.dir))
            .map_err(|_| {
                Error::new(
                    "goal_outcome_unknown",
                    "Archive durability could not be confirmed. Inspect the goal before retrying.",
                )
            })?;
        Ok(())
    }

    pub fn save(&self, goal: &Goal, fresh: bool) -> Result<(), Error> {
        self.save_observed(goal, fresh, |_| Ok(()))
    }

    fn save_observed(
        &self,
        goal: &Goal,
        fresh: bool,
        observe: impl Fn(Stage) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let bytes = serde_json::to_vec(goal).map_err(|_| unavailable())?;
        if bytes.len() as u64 > RECORD_LIMIT {
            return Err(unavailable());
        }
        stage_file(&self.dir, PENDING, &bytes)?;
        observe(Stage::BeforeRename)?;
        let flags = if fresh {
            fs::RenameFlags::NOREPLACE
        } else {
            fs::RenameFlags::empty()
        };
        fs::renameat_with(&self.dir, PENDING, &self.dir, filename(goal.id), flags)
            .map_err(|_| unavailable())?;
        observe(Stage::BeforeDirectorySync)?;
        fs::fsync(&self.dir).map_err(|_| Error::new("goal_outcome_unknown", "The goal was replaced, but durability could not be confirmed. Inspect it before retrying."))?;
        observe(Stage::Synced)?;
        Ok(())
    }
}

fn open_directory(parent: &OwnedFd, name: &str, private: bool) -> Result<OwnedFd, Error> {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let fd = match fs::openat(parent, name, flags, Mode::empty()) {
        Err(Errno::NOENT) => {
            match fs::mkdirat(parent, name, DIR) {
                Ok(()) | Err(Errno::EXIST) => (),
                Err(_) => return Err(unavailable()),
            }
            fs::openat(parent, name, flags, Mode::empty())
        }
        result => result,
    }
    .map_err(|_| unavailable())?;
    check_dir(&fd, private)?;
    fs::fsync(parent).map_err(|_| unavailable())?;
    Ok(fd)
}

fn read_goal(dir: &OwnedFd, id: u32) -> Result<Goal, Error> {
    let bytes = read_bounded(dir, &filename(id), RECORD_LIMIT)?;
    let goal: Goal = serde_json::from_slice(&bytes).map_err(|_| corrupted())?;
    if !goal.valid(id) {
        return Err(corrupted());
    }
    Ok(goal)
}

fn read_bounded(dir: &OwnedFd, name: &str, limit: u64) -> Result<Vec<u8>, Error> {
    let fd =
        fs::openat(dir, name, OFlags::RDONLY | file_flags(), Mode::empty()).map_err(|err| {
            if err == Errno::NOENT {
                missing()
            } else {
                corrupted()
            }
        })?;
    check_file(&fd).map_err(|_| corrupted())?;
    let mut bytes = Vec::new();
    File::from(fd)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| corrupted())?;
    if bytes.len() as u64 > limit {
        return Err(corrupted());
    }
    Ok(bytes)
}

fn stage_file(dir: &OwnedFd, name: &str, bytes: &[u8]) -> Result<(), Error> {
    match fs::unlinkat(dir, name, fs::AtFlags::empty()) {
        Ok(()) | Err(Errno::NOENT) => (),
        Err(_) => return Err(unavailable()),
    }
    let fd = fs::openat(
        dir,
        name,
        OFlags::WRONLY | file_flags() | OFlags::CREATE | OFlags::EXCL,
        FILE,
    )
    .map_err(|_| unavailable())?;
    check_file(&fd)?;
    let mut file = File::from(fd);
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| unavailable())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    BeforeRename,
    BeforeDirectorySync,
    Synced,
}

fn filename(id: u32) -> String {
    format!("{id}.json")
}

fn file_flags() -> OFlags {
    OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK
}

fn check_dir(fd: &OwnedFd, private: bool) -> Result<(), Error> {
    let stat = fs::fstat(fd).map_err(|_| unavailable())?;
    let permissions = stat.st_mode & 0o7777;
    if stat.st_uid != geteuid().as_raw()
        || permissions & 0o7022 != 0
        || (private && permissions != 0o700)
    {
        return Err(unavailable());
    }
    Ok(())
}

fn check_file(fd: &OwnedFd) -> Result<(), Error> {
    let stat = fs::fstat(fd).map_err(|_| unavailable())?;
    if stat.st_uid != geteuid().as_raw()
        || stat.st_mode & 0o7777 != 0o600
        || stat.st_nlink != 1
        || FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
    {
        return Err(unavailable());
    }
    Ok(())
}

pub(super) fn missing() -> Error {
    Error::new(
        "goal_not_found",
        "No goal with that ID is available in this project and profile.",
    )
}

#[cfg(test)]
mod tests;
