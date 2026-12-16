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
