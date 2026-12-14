//! An isolated shell sees sealed copies of operator-selected files, never the live project.

use std::{
    fs::File,
    io::{self, Read, Write},
    os::fd::{AsRawFd, OwnedFd, RawFd},
    path::{Component, Path, PathBuf},
    process::Command,
};

use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};

use crate::workdir::{WorkingDir, Workspace};

const BWRAP: &str = "/usr/bin/bwrap";
const MAX_FILES: usize = 16;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const BINARIES: &[&str] = &[
    "sh", "bash", "cat", "ls", "pwd", "printf", "sleep", "mkdir", "touch", "env", "head", "tail",
    "wc", "grep", "sed", "tr", "sort", "setsid",
];

#[derive(Clone)]
pub(super) struct Selection(Vec<PathBuf>);

pub(super) struct Snapshot(Vec<(PathBuf, OwnedFd)>);

impl Selection {
    pub(super) fn parse(value: Option<&str>) -> io::Result<Self> {
        let files: Vec<PathBuf> =
            serde_json::from_str(value.unwrap_or("[]")).map_err(io::Error::other)?;
        if files.len() > MAX_FILES {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut finite: Vec<PathBuf> = Vec::new();
        for file in files {
            let valid_component = |part: Component<'_>| match part {
                Component::Normal(name) => name.to_str().is_some_and(|name| {
                    !name.starts_with('.')
                        && !name.chars().any(char::is_control)
                        && !harmony_core::workspace::sensitive_component(name)
                        && !name.eq_ignore_ascii_case("credentials")
                        && !name.eq_ignore_ascii_case("secrets")
                }),
                _ => false,
            };
            if file.as_os_str().is_empty()
                || file.as_os_str().len() > 512
                || file.components().collect::<PathBuf>().as_os_str() != file.as_os_str()
                || !file.components().all(valid_component)
                || finite
                    .iter()
                    .any(|other| other.starts_with(&file) || file.starts_with(other))
            {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            finite.push(file);
        }
        Ok(Self(finite))
    }

    pub(super) fn files(&self) -> impl Iterator<Item = &Path> {
        self.0.iter().map(PathBuf::as_path)
    }

    pub(super) fn snapshot(&self, workspace: &Workspace) -> io::Result<Snapshot> {
        if !Path::new(BWRAP).is_file() {
            return Err(io::ErrorKind::NotFound.into());
        }
        let mut budget = MAX_BYTES;
        let mut files = Vec::with_capacity(self.0.len());
        for path in &self.0 {
            let source = workspace.open_isolated_file(path)?;
            if source.metadata()?.len() > budget as u64 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut data = Vec::new();
            source.take(budget as u64 + 1).read_to_end(&mut data)?;
            budget = budget
                .checked_sub(data.len())
                .ok_or(io::ErrorKind::InvalidData)?;
            if data.contains(&0) || std::str::from_utf8(&data).is_err() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let fd = memfd_create(
                "harmony-terminal-file",
                MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
            )?;
            let mut copy = File::from(fd);
            copy.write_all(&data)?;
            use std::io::{Seek, SeekFrom};
            copy.seek(SeekFrom::Start(0))?;
            fcntl_add_seals(
                &copy,
                SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK | SealFlags::SEAL,
            )?;
            files.push((path.clone(), copy.into()));
        }
        Ok(Snapshot(files))
    }
}

impl Snapshot {
    pub(super) fn files(&self) -> impl Iterator<Item = &Path> {
        self.0.iter().map(|(name, _)| name.as_path())
    }

    pub(super) fn command(&self, cwd: &WorkingDir, tty: bool) -> (Command, Vec<RawFd>) {
        let mut builder = Command::new(BWRAP);
        builder.args([
            "--unshare-all",
            "--unshare-user",
            "--disable-userns",
            "--die-with-parent",
            "--cap-drop",
            "ALL",
            "--clearenv",
            "--setenv",
            "PATH",
            "/usr/bin",
            "--setenv",
            "HOME",
            "/tmp/home",
            "--setenv",
            "LC_ALL",
            "C",
            "--dev",
            "/dev",
            "--size",
            "33554432",
            "--tmpfs",
            "/tmp",
            "--dir",
            "/tmp/home",
            "--dir",
            "/workspace",
            "--symlink",
            "usr/bin",
            "/bin",
        ]);
        for path in ["/usr/lib", "/usr/lib64"] {
            builder.args(["--ro-bind-try", path, path]);
        }
        for (target, link) in [("usr/lib", "/lib"), ("usr/lib64", "/lib64")] {
            builder.args(["--symlink", target, link]);
        }
        for binary in BINARIES {
            let path = format!("/usr/bin/{binary}");
            builder.args(["--ro-bind-try", &path, &path]);
        }
        let dir = if cwd.relative() == Path::new(".") {
            PathBuf::from("/workspace")
        } else {
            Path::new("/workspace").join(cwd.relative())
        };
        builder.arg("--dir").arg(&dir);
        let mut pass = Vec::with_capacity(self.0.len());
        for (name, contents) in &self.0 {
            let fd = contents.as_raw_fd();
            builder
                .arg("--ro-bind-data")
                .arg(fd.to_string())
                .arg(Path::new("/workspace").join(name));
            pass.push(fd);
        }
        if tty {
            builder.args(["--setenv", "TERM", "xterm-256color"]);
        }
        builder
            .args(["--remount-ro", "/", "--chdir"])
            .arg(dir)
            .arg("--");
        (builder, pass)
    }
}
