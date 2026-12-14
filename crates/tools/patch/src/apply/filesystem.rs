//! Descriptor-backed snapshots and workspace identity for candidate tests.

mod boundary;
mod directories;
mod metadata;
mod mutation;

use rustix::fd::OwnedFd;
use rustix::fs::{self, FileType, FlockOperation, Mode, OFlags, ResolveFlags, Stat};
use rustix::io::Errno;
use serde::Serialize;
use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const NO_LINKS: ResolveFlags = ResolveFlags::NO_SYMLINKS.union(ResolveFlags::NO_MAGICLINKS);
const CONFINED: ResolveFlags = NO_LINKS
    .union(ResolveFlags::BENEATH)
    .union(ResolveFlags::NO_XDEV);
const LOCK_WAIT: Duration = Duration::from_millis(500);
const ORDINARY_MODE: u32 = 0o777;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FsError {
    Outside,
    Boundary,
    Conflict,
    Limit,
    Denied,
    Unsupported,
    Io,
}

pub(crate) fn validate_path(path: &str) -> Result<(), FsError> {
    if harmony_core::workspace::sensitive_path(std::path::Path::new(path))
        || matches!(path.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
        || path.chars().any(|c| c == '\\' || c.is_control())
        || path.split('/').any(|part| {
            matches!(part, "" | "." | "..")
                || part.starts_with(".harmony-patch-")
                || [".git", ".hg", ".svn", ".bzr", ".jj"]
                    .iter()
                    .any(|admin| part.eq_ignore_ascii_case(admin))
        })
    {
        return Err(FsError::Outside);
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub(crate) parent: ParentIdentity,
    pub(crate) file: Option<FileImage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ParentIdentity {
    device: u64,
    inode: u64,
}

impl ParentIdentity {
    fn of(stat: &Stat) -> Self {
        Self {
            device: stat.st_dev,
            inode: stat.st_ino,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct FileIdentity {
    inode: ParentIdentity,
    mode: u32,
    owner: Ownership,
    size: i64,
    modified: (i64, u32),
    changed: (i64, u32),
}

impl FileIdentity {
    fn regular(stat: &Stat) -> Result<Self, FsError> {
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile || stat.st_nlink != 1 {
            return Err(FsError::Outside);
        }
        Ok(Self {
            inode: ParentIdentity::of(stat),
            mode: stat.st_mode,
            owner: Ownership::of(stat),
            size: stat.st_size,
            modified: (stat.st_mtime, stat.st_mtime_nsec as u32),
            changed: (stat.st_ctime, stat.st_ctime_nsec as u32),
        })
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Ownership {
    uid: u32,
    gid: u32,
}

impl Ownership {
    fn of(stat: &Stat) -> Self {
        Self {
            uid: stat.st_uid,
            gid: stat.st_gid,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileImage {
    pub(crate) bytes: Vec<u8>,
    pub(crate) mode: u32,
    pub(crate) label: Option<Vec<u8>>,
    identity: FileIdentity,
}

impl FileImage {
    pub(crate) fn fingerprint_metadata(&self) -> impl Serialize + '_ {
        &self.identity
    }

    pub(crate) fn owner(&self) -> Ownership {
        self.identity.owner
    }
}

/// The open directory description pins the authorized root and holds its flock.
pub(crate) struct Root {
    fd: OwnedFd,
    boundary: Option<boundary::Boundary>,
}

/// Read capability passed to the planner; no mutation methods are exposed.
pub(crate) struct WorkspaceReader<'a>(&'a Root);

impl WorkspaceReader<'_> {
    pub(crate) fn directory(&self, path: &str) -> Result<Option<ParentIdentity>, FsError> {
        self.0.directory(path)
    }

    pub(crate) fn read(&self, path: &str, limit: usize) -> Result<Snapshot, FsError> {
        self.0.read(path, limit)
    }
}

impl Root {
    pub(crate) fn fingerprint_identity(&self) -> Result<ParentIdentity, FsError> {
        fs::fstat(&self.fd)
            .map(|stat| ParentIdentity::of(&stat))
            .map_err(fs_error)
    }

    pub(crate) fn reader(&self) -> WorkspaceReader<'_> {
        WorkspaceReader(self)
    }

    pub(crate) fn boundary_fingerprint(&self) -> Option<impl Serialize + '_> {
        self.boundary.as_ref()
    }

    pub(crate) fn verify_boundary(&self, path: &Path) -> Result<(), FsError> {
        if let Some(expected) = &self.boundary {
            let actual = boundary::Boundary::verify(&self.fd, path)?;
            if expected != &actual {
                return Err(FsError::Boundary);
            }
        }
        Ok(())
    }

    pub(crate) fn open(path: &Path, dedicated_tmpfs: bool) -> Result<Self, FsError> {
        if !path.is_absolute() {
            return Err(FsError::Outside);
        }
        // The operator's absolute root may itself be on another mount. Only
        // lookups below that descriptor are forbidden to cross mount points.
        let fd = fs::openat2(
            fs::CWD,
            path,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            NO_LINKS,
        )
        .map_err(open_error)?;
        let boundary = dedicated_tmpfs
            .then(|| boundary::Boundary::verify(&fd, path))
            .transpose()?;
        let start = Instant::now();
        loop {
            match fs::flock(&fd, FlockOperation::NonBlockingLockExclusive) {
                Ok(()) => return Ok(Self { fd, boundary }),
                Err(Errno::WOULDBLOCK | Errno::INTR) => {
                    let left = LOCK_WAIT.saturating_sub(start.elapsed());
                    if left.is_zero() {
                        return Err(FsError::Conflict);
                    }
                    std::thread::sleep(left.min(Duration::from_millis(10)));
                }
                Err(Errno::INVAL) => return Err(FsError::Unsupported),
                Err(err) => return Err(fs_error(err)),
            }
        }
    }

    pub(crate) fn read(&self, path: &str, limit: usize) -> Result<Snapshot, FsError> {
        let (parent_path, leaf) = split(path)?;
        let (parent, identity) = self.parent(parent_path)?;
        let file = read_image(&parent, leaf, limit)?;
        metadata::check_parent(&parent)?;
        self.check_parent(parent_path, &identity)?;
        check_entry(&parent, leaf, file.as_ref())?;
        Ok(Snapshot {
            parent: identity,
            file,
        })
    }

    fn parent(&self, path: &str) -> Result<(OwnedFd, ParentIdentity), FsError> {
        let dir =
            confined_open(&self.fd, path, OFlags::PATH | OFlags::DIRECTORY).map_err(open_error)?;
        let identity = ParentIdentity::of(&fs::fstat(&dir).map_err(fs_error)?);
        Ok((dir, identity))
    }

    fn check_parent(&self, path: &str, expected: &ParentIdentity) -> Result<(), FsError> {
        if &self.parent(path)?.1 != expected {
            return Err(FsError::Conflict);
        }
        Ok(())
    }
}

fn split(path: &str) -> Result<(&str, &str), FsError> {
    validate_path(path)?;
    Ok(path.rsplit_once('/').unwrap_or((".", path)))
}

fn confined_open(parent: &OwnedFd, path: &str, flags: OFlags) -> Result<OwnedFd, Errno> {
    fs::openat2(
        parent,
        path,
        flags | OFlags::CLOEXEC,
        Mode::empty(),
        CONFINED,
    )
}

fn entry_handle(parent: &OwnedFd, leaf: &str) -> Result<Option<(OwnedFd, FileIdentity)>, FsError> {
    // O_PATH inspects the types without opening a device or blocking on a FIFO.
    match confined_open(parent, leaf, OFlags::PATH) {
        Ok(fd) => {
            let identity = FileIdentity::regular(&fs::fstat(&fd).map_err(fs_error)?)?;
            Ok(Some((fd, identity)))
        }
        Err(Errno::NOENT) => Ok(None),
        Err(err) => Err(open_error(err)),
    }
}

fn entry(parent: &OwnedFd, leaf: &str) -> Result<Option<FileIdentity>, FsError> {
    Ok(entry_handle(parent, leaf)?.map(|(_, identity)| identity))
}

fn reopen(checked: &OwnedFd) -> Result<OwnedFd, FsError> {
    use harmony_generic::io::descriptor::{ReopenError, reopen_readable};
    reopen_readable(checked, true).map_err(|error| match error {
        ReopenError::ProcUnavailable => FsError::Unsupported,
        ReopenError::InspectProc(error) => fs_error(error),
        ReopenError::Open(error) => open_error(error),
    })
}

fn check_entry(parent: &OwnedFd, leaf: &str, expected: Option<&FileImage>) -> Result<(), FsError> {
    if entry(parent, leaf)?.as_ref() != expected.map(|image| &image.identity) {
        return Err(FsError::Conflict);
    }
    Ok(())
}

fn read_image(parent: &OwnedFd, leaf: &str, limit: usize) -> Result<Option<FileImage>, FsError> {
    let Some((checked, identity)) = entry_handle(parent, leaf)? else {
        return Ok(None);
    };
    let size = u64::try_from(identity.size).map_err(|_| FsError::Io)?;
    if size > limit as u64 {
        return Err(FsError::Limit);
    }
    let file = File::from(reopen(&checked)?);
    let label = metadata::source_label(&file)?;
    let stat = || {
        fs::fstat(&file)
            .map_err(fs_error)
            .and_then(|stat| FileIdentity::regular(&stat))
    };
    if stat()? != identity {
        return Err(FsError::Conflict);
    }
    let bounded = harmony_generic::io::read_bounded(&file, limit).map_err(std_io_error)?;
    let bytes = bounded.bytes;
    if stat()? != identity || entry(parent, leaf)?.as_ref() != Some(&identity) {
        return Err(FsError::Conflict);
    }
    if bounded.exceeded {
        return Err(FsError::Limit);
    }
    if bytes.len() as u64 != size {
        return Err(FsError::Conflict);
    }
    Ok(Some(FileImage {
        bytes,
        mode: identity.mode & ORDINARY_MODE,
        label,
        identity,
    }))
}

fn temporary_name() -> String {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    format!(".harmony-patch-{}-{serial:x}", std::process::id())
}

fn open_error(err: Errno) -> FsError {
    match err {
        // The flags are fixed. No fallback may relax the kernel's guarantees.
        Errno::INVAL | Errno::TOOBIG => FsError::Unsupported,
        _ => fs_error(err),
    }
}

fn fs_error(err: Errno) -> FsError {
    match err {
        Errno::LOOP | Errno::XDEV | Errno::NOTDIR | Errno::ISDIR | Errno::NAMETOOLONG => {
            FsError::Outside
        }
        Errno::NOENT | Errno::EXIST | Errno::AGAIN | Errno::BUSY | Errno::STALE => {
            FsError::Conflict
        }
        Errno::ACCESS | Errno::PERM | Errno::ROFS => FsError::Denied,
        Errno::NOSYS | Errno::OPNOTSUPP => FsError::Unsupported,
        _ => FsError::Io,
    }
}

fn std_io_error(err: std::io::Error) -> FsError {
    Errno::from_io_error(&err).map_or(FsError::Io, fs_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Read;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn readable_handle_opens_the_checked_inode_not_a_substituted_path() {
        let dir = Scratch::new();
        let root = Root::open(&dir.0, false).unwrap();
        fs::write(dir.0.join("file"), b"checked").unwrap();
        let (checked, _) = entry_handle(&root.fd, "file").unwrap().unwrap();
        fs::rename(dir.0.join("file"), dir.0.join("moved")).unwrap();
        fs::write(dir.0.join("file"), b"replacement").unwrap();
        let mut bytes = Vec::new();
        File::from(reopen(&checked).unwrap())
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, b"checked");
    }

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            loop {
                let path = std::env::temp_dir().join(format!(
                    "harmony-patch-fs-test-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match fs::create_dir(&path) {
                    Ok(()) => return Self(path),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => panic!("{e}"),
                }
            }
        }

        fn entries(&self) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(&self.0)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn rejects_unsafe_path_syntax() {
        for path in [
            "",
            "/outside",
            "C:/outside",
            "z:outside",
            "a\\b",
            "a\nb",
            "a\0b",
            "a\u{85}b",
            "..",
            "a/../b",
            ".",
            "./a",
            "a/./b",
            "a//b",
            "a/",
            ".git/file",
            "a/.hg",
            "a/.svn/file",
            "a/.bzr/file",
            "a/.jj/file",
        ] {
            assert_eq!(validate_path(path), Err(FsError::Outside), "{path:?}");
        }
        for path in [
            "file",
            "src/sub/file name",
            "a/.github/file",
            "a/..name",
            "árbol",
        ] {
            assert_eq!(validate_path(path), Ok(()), "{path:?}");
        }
    }

    #[test]
    fn root_and_leaf_links_and_special_files_are_rejected() {
        let scratch = Scratch::new();
        let workspace = scratch.0.join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir(workspace.join("dir")).unwrap();
        fs::write(scratch.0.join("outside"), b"outside").unwrap();
        symlink(&workspace, scratch.0.join("alias")).unwrap();
        symlink("../outside", workspace.join("leaf")).unwrap();
        symlink("dir", workspace.join("middle")).unwrap();
        fs::hard_link(scratch.0.join("outside"), workspace.join("hard")).unwrap();
        rustix::fs::mkfifoat(
            rustix::fs::CWD,
            workspace.join("fifo"),
            rustix::fs::Mode::RUSR,
        )
        .unwrap();

        assert!(matches!(
            Root::open(Path::new("workspace"), false),
            Err(FsError::Outside)
        ));
        assert!(matches!(
            Root::open(&scratch.0.join("alias"), false),
            Err(FsError::Outside)
        ));
        assert!(matches!(
            Root::open(&scratch.0.join("alias/dir"), false),
            Err(FsError::Outside)
        ));
        let root = Root::open(&workspace, false).unwrap();
        for path in [
            "leaf",
            "middle/new",
            "dir",
            "hard",
            "fifo",
            "../outside",
            "a/.git/file",
        ] {
            assert_eq!(root.read(path, 20), Err(FsError::Outside), "{path}");
        }
        fs::write(workspace.join("replace"), b"inside").unwrap();
        let before = root.read("replace", 20).unwrap();
        fs::rename(workspace.join("replace"), workspace.join("saved")).unwrap();
        symlink("../outside", workspace.join("replace")).unwrap();
        assert_eq!(
            root.write("replace", &before, b"changed", 0o600, None, None),
            Err(FsError::Outside)
        );
        assert_eq!(root.delete("replace", &before), Err(FsError::Outside));
        assert_eq!(
            fs::read_link(workspace.join("replace")).unwrap(),
            Path::new("../outside")
        );
        assert_eq!(fs::read(scratch.0.join("outside")).unwrap(), b"outside");
    }

    #[test]
    fn authorized_mount_is_allowed_but_crossing_into_it_is_not() {
        use std::os::unix::fs::MetadataExt;

        let proc = Path::new("/proc");
        let Ok(proc_stat) = fs::metadata(proc) else {
            return;
        };
        if proc_stat.dev() == fs::metadata("/").unwrap().dev() {
            return;
        }
        // Separate scopes: the lock is on the selected root, never a file in it.
        assert!(Root::open(proc, false).is_ok());
        let root = Root::open(Path::new("/"), false).unwrap();
        assert_eq!(root.read("proc/version", 1), Err(FsError::Outside));
        assert_eq!(root.read("proc", 1), Err(FsError::Outside));
    }

    #[test]
    fn read_is_bounded_and_creates_no_artifact() {
        let scratch = Scratch::new();
        let path = scratch.0.join("file");
        fs::write(&path, b"abc").unwrap();
        let old_access = std::time::UNIX_EPOCH + Duration::from_secs(60);
        File::open(&path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_accessed(old_access))
            .unwrap();
        let root = Root::open(&scratch.0, false).unwrap();
        assert_eq!(root.read("file", 2), Err(FsError::Limit));
        assert_eq!(root.read("file", 3).unwrap().file.unwrap().bytes, b"abc");
        assert_eq!(root.read("missing", 0).unwrap().file, None);
        assert_eq!(root.read("missing/leaf", 0), Err(FsError::Conflict));
        assert_eq!(scratch.entries(), ["file"]);
        assert_eq!(fs::metadata(&path).unwrap().accessed().unwrap(), old_access);
        assert_eq!(fs::read(path).unwrap(), b"abc");
    }

    #[test]
    fn create_update_and_delete_revalidate_preimages_and_preserve_ordinary_mode() {
        let scratch = Scratch::new();
        let root = Root::open(&scratch.0, false).unwrap();
        let missing = root.read("file", 0).unwrap();
        root.write("file", &missing, b"first", 0o7651, None, None)
            .unwrap();
        assert_eq!(
            root.write("file", &missing, b"clobber", 0o600, None, None),
            Err(FsError::Conflict)
        );
        assert_eq!(root.delete("file", &missing), Err(FsError::Conflict));
        let first = root.read("file", 10).unwrap();
        let image = first.file.as_ref().unwrap();
        assert_eq!(image.mode, 0o651);
        assert_eq!(image.bytes, b"first");
        assert_eq!(
            fs::metadata(scratch.0.join("file"))
                .unwrap()
                .permissions()
                .mode()
                & 0o7777,
            0o651
        );
        root.write("file", &first, b"second", image.mode, None, None)
            .unwrap();
        assert_eq!(root.delete("file", &first), Err(FsError::Conflict));
        let second = root.read("file", 10).unwrap();
        assert_eq!(second.file.as_ref().unwrap().bytes, b"second");
        assert_eq!(second.file.as_ref().unwrap().mode, 0o651);
        assert_eq!(scratch.entries(), ["file"]);
        root.delete("file", &second).unwrap();
        assert!(scratch.entries().is_empty());
    }

    #[test]
    fn different_inode_or_parent_conflicts_even_with_identical_contents() {
        let scratch = Scratch::new();
        fs::create_dir(scratch.0.join("dir")).unwrap();
        fs::write(scratch.0.join("dir/file"), b"same").unwrap();
        let root = Root::open(&scratch.0, false).unwrap();
        let snapshot = root.read("dir/file", 4).unwrap();
        let missing = root.read("dir/new", 0).unwrap();
        fs::write(scratch.0.join("dir/file"), b"else").unwrap();
        assert_eq!(
            root.write("dir/file", &snapshot, b"changed", 0o600, None, None),
            Err(FsError::Conflict)
        );
        assert_eq!(root.delete("dir/file", &snapshot), Err(FsError::Conflict));
        fs::write(scratch.0.join("dir/file"), b"same").unwrap();
        fs::rename(scratch.0.join("dir/file"), scratch.0.join("dir/original")).unwrap();
        fs::write(scratch.0.join("dir/file"), b"same").unwrap();
        assert_eq!(
            root.write("dir/file", &snapshot, b"changed", 0o600, None, None),
            Err(FsError::Conflict)
        );
        assert_eq!(root.delete("dir/file", &snapshot), Err(FsError::Conflict));
        fs::rename(scratch.0.join("dir"), scratch.0.join("old")).unwrap();
        fs::create_dir(scratch.0.join("dir")).unwrap();
        assert_eq!(
            root.write("dir/new", &missing, b"changed", 0o600, None, None),
            Err(FsError::Conflict)
        );
        assert!(!scratch.0.join("dir/new").exists());
        assert!(!scratch.0.join("old/new").exists());
        assert_eq!(fs::read(scratch.0.join("old/file")).unwrap(), b"same");
        assert_eq!(fs::read(scratch.0.join("old/original")).unwrap(), b"same");
    }

    #[test]
    fn competing_process_is_bounded_and_leaves_no_lockfile() {
        if let Some(path) = std::env::var_os("HARMONY_PATCH_TEST_LOCK_CHILD") {
            assert!(matches!(
                Root::open(Path::new(&path), false),
                Err(FsError::Conflict)
            ));
            return;
        }
        let scratch = Scratch::new();
        let root = Root::open(&scratch.0, false).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg(
                concat!(
                    module_path!(),
                    "::competing_process_is_bounded_and_leaves_no_lockfile"
                )
                .split_once("::")
                .unwrap()
                .1,
            )
            .env("HARMONY_PATCH_TEST_LOCK_CHILD", &scratch.0)
            .output()
            .unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{output:?}"
        );
        assert!(scratch.entries().is_empty());
        drop(root);
        assert!(Root::open(&scratch.0, false).is_ok());
    }
}
