//! Private journal storage, isolated from project IO and model-visible data.
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

use harmony_core::Error;
use rustix::{
    fd::OwnedFd,
    fs::{self, FileType, FlockOperation, Mode, OFlags, ResolveFlags},
    io::Errno,
};

use super::{Journal, limit, unavailable};

const MAX_JOURNAL: usize = 32 * 1024 * 1024;
const DIRECTORY_MODE: Mode = Mode::RUSR.union(Mode::WUSR).union(Mode::XUSR);
const FILE_MODE: Mode = Mode::RUSR.union(Mode::WUSR);
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW);
const RESOLVE: ResolveFlags = ResolveFlags::NO_SYMLINKS.union(ResolveFlags::NO_MAGICLINKS);

pub(super) struct Store {
    directory: OwnedFd,
    owner: u32,
}

impl Store {
    pub(super) fn open(home: &Path, id: &str, create: bool) -> Result<Option<Self>, Error> {
        if !home.is_absolute() {
            return Err(unavailable());
        }
        let mut directory = fs::openat2(fs::CWD, home, DIRECTORY, Mode::empty(), RESOLVE)
            .map_err(|_| unavailable())?;
        let owner = rustix::process::geteuid().as_raw();
        directory_metadata(&directory, owner, false)?;
        for (component, private) in [
            (".pi", false),
            ("harmony", false),
            ("sessions", false),
            (".snapshots", true),
            (id, true),
        ] {
            directory = match fs::openat(&directory, component, DIRECTORY, Mode::empty()) {
                Ok(fd) => fd,
                Err(Errno::NOENT) if !create => return Ok(None),
                Err(Errno::NOENT) => {
                    match fs::mkdirat(&directory, component, DIRECTORY_MODE) {
                        Ok(()) => fs::fsync(&directory).map_err(|_| unavailable())?,
                        Err(Errno::EXIST) => (),
                        Err(_) => return Err(unavailable()),
                    }
                    fs::openat(&directory, component, DIRECTORY, Mode::empty())
                        .map_err(|_| unavailable())?
                }
                Err(_) => return Err(unavailable()),
            };
            directory_metadata(&directory, owner, private)?;
        }
        fs::flock(&directory, FlockOperation::NonBlockingLockExclusive)
            .map_err(|_| unavailable())?;
        if !matches!(
            fs::statat(&directory, "journal.tmp", fs::AtFlags::SYMLINK_NOFOLLOW),
            Err(Errno::NOENT)
        ) {
            return Err(unavailable());
        }
        Ok(Some(Self { directory, owner }))
    }

    pub(super) fn read(&self) -> Result<Option<Journal>, Error> {
        let file = match fs::openat(
            &self.directory,
            "journal.json",
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        ) {
            Ok(fd) => File::from(fd),
            Err(Errno::NOENT) => return Ok(None),
            Err(_) => return Err(unavailable()),
        };
        let before = self.metadata(&file)?;
        let mut bytes = Vec::new();
        (&file)
            .take(MAX_JOURNAL as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| unavailable())?;
        let after = self.metadata(&file)?;
        if bytes.len() > MAX_JOURNAL
            || before.st_size != bytes.len() as i64
            || (before.st_size, before.st_ctime, before.st_ctime_nsec)
                != (after.st_size, after.st_ctime, after.st_ctime_nsec)
        {
            return Err(unavailable());
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| unavailable())
    }

    fn metadata(&self, file: &File) -> Result<fs::Stat, Error> {
        let stat = fs::fstat(file).map_err(|_| unavailable())?;
        if stat.st_uid != self.owner
            || stat.st_mode & 0o7777 != 0o600
            || stat.st_nlink != 1
            || FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
            || stat.st_size < 0
            || stat.st_size > MAX_JOURNAL as i64
        {
            return Err(unavailable());
        }
        Ok(stat)
    }

    pub(super) fn write(&self, journal: &Journal) -> Result<(), Error> {
        self.write_with_headroom(journal, 0)
    }

    pub(super) fn write_with_headroom(
        &self,
        journal: &Journal,
        reserve: usize,
    ) -> Result<(), Error> {
        let bytes = serde_json::to_vec(journal).map_err(|_| unavailable())?;
        if bytes.len() > MAX_JOURNAL.saturating_sub(reserve) {
            return Err(limit());
        }
        let mut temporary = File::from(
            fs::openat(
                &self.directory,
                "journal.tmp",
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                FILE_MODE,
            )
            .map_err(|_| unavailable())?,
        );
        let result = (|| {
            fs::fchmod(&temporary, FILE_MODE).map_err(|_| unavailable())?;
            temporary.write_all(&bytes).map_err(|_| unavailable())?;
            temporary.sync_all().map_err(|_| unavailable())?;
            fs::renameat(
                &self.directory,
                "journal.tmp",
                &self.directory,
                "journal.json",
            )
            .map_err(|_| unavailable())?;
            fs::fsync(&self.directory).map_err(|_| unavailable())
        })();
        if result.is_err() {
            let _ = fs::unlinkat(&self.directory, "journal.tmp", fs::AtFlags::empty());
        }
        result
    }
}

fn directory_metadata(directory: &OwnedFd, owner: u32, private: bool) -> Result<(), Error> {
    let stat = fs::fstat(directory).map_err(|_| unavailable())?;
    if stat.st_uid != owner
        || stat.st_mode & 0o022 != 0
        || (private && stat.st_mode & 0o7777 != 0o700)
    {
        return Err(unavailable());
    }
    Ok(())
}
