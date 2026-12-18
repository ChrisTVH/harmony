//! Choose a default launcher scope; this private probe never opens project files.
use std::{
    ffi::OsString,
    fs,
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

fn ordinary_directory(path: &Path, home: &Path) -> bool {
    // Application state is not a project by default. Respect relocated XDG
    // roots as well as the conventional private folders beneath this HOME.
    if [".config", ".cache", ".local", ".var/app"]
        .iter()
        .any(|base| path.starts_with(home.join(base)))
        || [
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_CACHE_HOME",
            "XDG_STATE_HOME",
            "XDG_RUNTIME_DIR",
        ]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .filter_map(|p| p.canonicalize().ok())
        .any(|base| path.starts_with(base))
    {
        return false;
    }
    // A bare directory is selected without Git or an operator override. Do
    // not trust peer-writable trees; /tmp itself is never a workspace, but
    // a private workspace beneath a trusted sticky directory is fine.
    let owner = rustix::process::geteuid().as_raw();
    path.ancestors().all(|dir| {
        fs::symlink_metadata(dir).is_ok_and(|m| {
            m.is_dir()
                && (m.uid() == owner || (dir != path && m.uid() == 0))
                && (m.mode() & 0o022 == 0 || (dir != path && m.mode() & 0o1000 != 0))
        })
    })
}

fn eligible(root: &Path, cwd: &Path, home: &Path) -> bool {
    let protected_tree = [
        "/boot", "/dev", "/etc", "/proc", "/root", "/run", "/sys", "/usr", "/var",
    ];
    let broad = [
        "/", "/bin", "/home", "/lib", "/lib64", "/media", "/mnt", "/opt", "/sbin", "/srv", "/tmp",
        "/var/tmp",
    ];
    let protected = |path: &Path| {
        harmony_core::workspace::sensitive_path(path)
            || path
                .components()
                .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
    };
    cwd.starts_with(root)
        && !home.starts_with(root)
        && !protected(cwd)
        && !broad.iter().any(|dir| root == Path::new(dir))
        && (!protected_tree.iter().any(|dir| root.starts_with(dir))
            || root.starts_with("/var/tmp")
            || (root.starts_with(home)
                && (home.starts_with("/root") || home.starts_with("/var/home"))))
}

pub(super) fn run(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    let refuse = || io::Error::other("No eligible default workspace.");
    let worktree = args.next().map(PathBuf::from);
    if args.next().is_some() || worktree.as_ref().is_some_and(|path| !path.is_absolute()) {
        return Err(refuse());
    }
    let cwd = std::env::current_dir()?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(refuse)?
        .canonicalize()?;
    let root = if let Some(worktree) = worktree {
        worktree.canonicalize()?
    } else {
        if !ordinary_directory(&cwd, &home) {
            return Err(refuse());
        }
        cwd.clone()
    };
    let path = root
        .to_str()
        .filter(|name| !name.chars().any(char::is_control))
        .filter(|_| eligible(&root, &cwd, &home))
        .ok_or_else(refuse)?;
    writeln!(io::stdout().lock(), "{path}")
}
