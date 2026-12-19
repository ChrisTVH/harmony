//! An isolated shell sees sealed copies of operator-selected files, never the live project.
mod toolchain;
pub(super) use toolchain::Toolchain;

use std::{
    fmt::Write as _,
    io::{self, Seek, Write},
    os::fd::{AsRawFd, OwnedFd, RawFd},
    path::{Component, Path, PathBuf},
    process::Command,
};

use harmony_generic::{io::read_bounded, linux::memfd};

use crate::workdir::{WorkingDir, Workspace};

const BWRAP: &str = "/usr/bin/bwrap";
pub(super) const SCRATCH_PATH: &str = "/tmp/harmony";
pub(super) const TMPFS_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FILES: usize = 16;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const BINARIES: &[&str] = &[
    "sh", "bash", "cat", "ls", "pwd", "printf", "sleep", "mkdir", "touch", "env", "head", "tail",
    "wc", "grep", "sed", "tr", "sort", "setsid",
];

#[derive(Clone)]
pub(super) struct Selection(Vec<PathBuf>, Toolchain);

pub(super) struct Snapshot {
    pub(super) home_tools: toolchain::HomeTools,
    files: Vec<(PathBuf, OwnedFd)>,
    imports: Vec<(ImportReceipt, OwnedFd)>,
    toolchain: Toolchain,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ScratchInput {
    pub(super) path: String,
    pub(super) text: String,
}

#[derive(serde::Serialize)]
pub(super) struct ImportReceipt {
    path: PathBuf,
    bytes: usize,
    sha256: String,
}

fn sealed_copy(content: &[u8]) -> io::Result<OwnedFd> {
    let mut copy = memfd::create("harmony-terminal-file")?;
    copy.write_all(content)?;
    copy.rewind()?;
    memfd::seal(&copy)?;
    Ok(copy.into())
}

fn scratch_imports(items: Vec<ScratchInput>) -> io::Result<Vec<(ImportReceipt, OwnedFd)>> {
    if items.len() > 4 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut imports: Vec<(ImportReceipt, OwnedFd)> = Vec::with_capacity(items.len());
    let mut budget = 8 * 1024;
    for item in items {
        let bytes = item.text.as_bytes();
        let path = PathBuf::from(&item.path);
        let valid = |part: &str| {
            !part.is_empty()
                && part.len() <= 64
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
                && !harmony_core::workspace::sensitive_component(part)
                && !part.eq_ignore_ascii_case("secrets")
                && !part.eq_ignore_ascii_case("credentials")
        };
        if item.path.len() > 228
            || !item.path.split('/').all(valid)
            || bytes.len() > budget
            || bytes.contains(&0)
            || imports
                .iter()
                .any(|(old, _)| old.path.starts_with(&path) || path.starts_with(&old.path))
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        budget -= bytes.len();
        let mut sha256 = String::with_capacity(64);
        for byte in ring::digest::digest(&ring::digest::SHA256, bytes).as_ref() {
            write!(sha256, "{byte:02x}").expect("write to String");
        }
        imports.push((
            ImportReceipt {
                path,
                bytes: bytes.len(),
                sha256,
            },
            sealed_copy(bytes)?,
        ));
    }
    Ok(imports)
}

impl Selection {
    pub(super) fn parse(value: Option<&str>, toolchain: Toolchain) -> io::Result<Self> {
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
        Ok(Self(finite, toolchain))
    }

    pub(super) fn files(&self) -> impl Iterator<Item = &Path> {
        self.0.iter().map(PathBuf::as_path)
    }

    pub(super) fn toolchain(&self) -> Toolchain {
        self.1
    }

    pub(super) fn snapshot(
        &self,
        workspace: &Workspace,
        scratch: Vec<ScratchInput>,
    ) -> io::Result<Snapshot> {
        if !Path::new(BWRAP).is_file() {
            return Err(io::ErrorKind::NotFound.into());
        }
        self.1.verify()?;
        let mut budget = MAX_BYTES;
        let mut files = Vec::with_capacity(self.0.len());
        for path in &self.0 {
            let source = workspace.open_isolated_file(path)?;
            if source.metadata()?.len() > budget as u64 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let input = read_bounded(source, budget)?;
            if input.exceeded {
                return Err(io::ErrorKind::InvalidData.into());
            }
            budget -= input.bytes.len();
            if input.bytes.contains(&0) || std::str::from_utf8(&input.bytes).is_err() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            files.push((path.clone(), sealed_copy(&input.bytes)?));
        }
        Ok(Snapshot {
            home_tools: toolchain::HomeTools::discover(self.1),
            files,
            imports: scratch_imports(scratch)?,
            toolchain: self.1,
        })
    }
}

impl Snapshot {
    pub(super) fn toolchain(&self) -> Toolchain {
        self.toolchain
    }

    pub(super) fn files(&self) -> impl Iterator<Item = &Path> {
        self.files.iter().map(|(name, _)| name.as_path())
    }

    pub(super) fn imports(&self) -> impl Iterator<Item = &ImportReceipt> {
        self.imports.iter().map(|(receipt, _)| receipt)
    }

    pub(super) fn command(
        &self,
        cwd: &WorkingDir,
        tty: bool,
        network: Option<&crate::network::Broker>,
    ) -> (Command, Vec<RawFd>) {
        let mut builder = Command::new(BWRAP);
        let tmpfs_size = TMPFS_BYTES.to_string();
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
            "TMPDIR",
            SCRATCH_PATH,
            "--setenv",
            "LC_ALL",
            "C",
            "--dev",
            "/dev",
            "--size",
            tmpfs_size.as_str(),
            "--tmpfs",
            "/tmp",
            "--perms",
            "0700",
            "--dir",
            SCRATCH_PATH,
            "--dir",
            "/tmp/home",
            "--dir",
            "/workspace",
            "--symlink",
            "usr/bin",
            "/bin",
        ]);
        for (target, link) in [("usr/lib", "/lib"), ("usr/lib64", "/lib64")] {
            builder.args(["--symlink", target, link]);
        }
        self.toolchain.append_mounts(&mut builder, BINARIES);
        let dir = if cwd.relative() == Path::new(".") {
            PathBuf::from("/workspace")
        } else {
            Path::new("/workspace").join(cwd.relative())
        };
        builder.arg("--dir").arg(&dir);
        let mut pass = Vec::with_capacity(self.files.len() + self.imports.len());
        self.home_tools.append_mounts(&mut builder, &mut pass);
        for (name, contents) in &self.files {
            let fd = contents.as_raw_fd();
            builder
                .arg("--ro-bind-data")
                .arg(fd.to_string())
                .arg(Path::new("/workspace").join(name));
            pass.push(fd);
        }
        if !self.imports.is_empty() {
            let import_root = Path::new(SCRATCH_PATH).join("inputs");
            builder.arg("--dir").arg(&import_root);
            for (receipt, contents) in &self.imports {
                let fd = contents.as_raw_fd();
                builder
                    .arg("--ro-bind-data")
                    .arg(fd.to_string())
                    .arg(import_root.join(&receipt.path));
                pass.push(fd);
            }
        }
        if let Some(network) = network {
            network.configure(&mut builder, &mut pass);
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
