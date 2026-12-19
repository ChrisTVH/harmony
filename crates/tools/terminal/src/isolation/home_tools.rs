//! Select known native programs by descriptor, never a user's bin directory or environment.
use super::Toolchain;
use harmony_generic::linux::descriptor::reopen_readable;
use ring::digest::{Context, SHA256};
use rustix::fs::{self, Mode, OFlags};
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fmt::Write,
    fs::File,
    io,
    os::{
        fd::{AsRawFd, RawFd},
        unix::fs::{FileExt, MetadataExt},
    },
    path::{Component, Path},
    process::Command,
};

#[path = "home_tools_rust.rs"]
mod rust;

const ROOT: &str = "/opt/harmony-tools";
const EXEC: &[u8] = b"\x7fELF";

struct Pinned {
    dest: String,
    file: File,
    stamp: [u64; 6],
}
fn stamp(file: &File) -> io::Result<[u64; 6]> {
    let m = file.metadata()?;
    Ok([
        m.dev(),
        m.ino(),
        m.len(),
        m.ctime() as u64,
        m.ctime_nsec() as u64,
        m.mode() as u64,
    ])
}
fn forbidden<T>() -> io::Result<T> {
    Err(io::ErrorKind::PermissionDenied.into())
}
fn owner() -> u32 {
    // SAFETY: geteuid takes no pointers and has no preconditions.
    unsafe { libc::geteuid() }
}
fn open_dir(base: &File, name: &OsStr) -> io::Result<File> {
    Ok(fs::openat(
        base,
        name,
        OFlags::DIRECTORY | OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        Mode::empty(),
    )?
    .into())
}
fn private_dir(dir: &File) -> io::Result<()> {
    let m = dir.metadata()?;
    if m.uid() != owner() || m.mode() & 0o022 != 0 {
        return forbidden();
    }
    Ok(())
}
fn home_root(path: &Path) -> io::Result<File> {
    if !path.is_absolute() || path.parent().is_none() {
        return forbidden();
    }
    let mut root = File::open("/")?;
    for c in path.components() {
        match c {
            Component::RootDir => {}
            Component::Normal(name) => root = open_dir(&root, name)?,
            _ => return forbidden(),
        }
    }
    private_dir(&root)?;
    Ok(root)
}
fn beneath(base: &File, names: &[&str]) -> io::Result<File> {
    let mut dir = base.try_clone()?;
    for name in names {
        dir = open_dir(&dir, OsStr::new(name))?;
        private_dir(&dir)?;
    }
    Ok(dir)
}
fn pin(dir: &File, name: &str, dest: String, magic: &[u8], executable: bool) -> io::Result<Pinned> {
    let fd: File = fs::openat(
        dir,
        name,
        OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW,
        Mode::empty(),
    )?
    .into();
    let m = fd.metadata()?;
    if !m.is_file()
        || m.uid() != owner()
        || m.mode() & 0o6022 != 0
        || m.nlink() != 1
        || (executable && m.mode() & 0o100 == 0)
        || !(8..=512 * 1024 * 1024).contains(&m.len())
    {
        return forbidden();
    }
    let file: File = reopen_readable(&fd, true)?.into();
    let mut header = [0u8; 8];
    file.read_exact_at(&mut header, 0)?;
    if !header.starts_with(magic) {
        return forbidden();
    }
    Ok(Pinned {
        stamp: stamp(&file)?,
        file,
        dest,
    })
}
#[derive(Default)]
pub(crate) struct HomeTools {
    files: Vec<Pinned>,
    names: BTreeMap<&'static str, String>,
}
impl HomeTools {
    pub(crate) fn discover(profile: Toolchain) -> Self {
        if profile != Toolchain::System {
            return Self::default();
        }
        std::env::var_os("HOME")
            .and_then(|value| home_root(Path::new(&value)).ok())
            .map(|home| Self::from_dir(&home))
            .unwrap_or_default()
    }
    fn from_dir(home: &File) -> Self {
        let mut result = Self::default();
        for (parts, names) in [
            (&[".bun", "bin"][..], &["bun"][..]),
            (&[".local", "bin"][..], &["uv", "uvx", "ruff"][..]),
        ] {
            let Ok(dir) = beneath(home, parts) else {
                continue;
            };
            for &name in names {
                if let Ok(file) = pin(&dir, name, format!("{ROOT}/bin/{name}"), EXEC, true) {
                    result.register(
                        if name == "bun" {
                            &["bun", "bunx"][..]
                        } else {
                            std::slice::from_ref(&name)
                        },
                        vec![file],
                    );
                }
            }
        }
        rust::collect(&mut result, home);
        result
    }
    fn register(&mut self, names: &[&'static str], mut files: Vec<Pinned>) {
        files.sort_by(|a, b| a.dest.cmp(&b.dest));
        let mut hash = Context::new(&SHA256);
        for file in &files {
            hash.update(file.dest.as_bytes());
            hash.update(&[0]);
            for n in file.stamp {
                hash.update(&n.to_le_bytes());
            }
        }
        let mut label = String::with_capacity(64);
        for b in hash.finish().as_ref() {
            write!(&mut label, "{b:02x}").unwrap();
        }
        for name in names {
            self.names.insert(name, label.clone());
        }
        self.files.extend(files);
    }
    pub(crate) fn identities(&self) -> &BTreeMap<&'static str, String> {
        &self.names
    }
    pub(crate) fn unchanged(&self) -> bool {
        self.files
            .iter()
            .all(|file| stamp(&file.file).is_ok_and(|now| now == file.stamp))
    }
    pub(crate) fn append_mounts(&self, builder: &mut Command, pass: &mut Vec<RawFd>) {
        if self.files.is_empty() {
            return;
        }
        builder.args([
            "--dir",
            ROOT,
            "--dir",
            "/opt/harmony-tools/bin",
            "--setenv",
            "PATH",
            "/usr/bin:/opt/harmony-tools/bin",
        ]);
        for file in &self.files {
            let fd = file.file.as_raw_fd();
            builder
                .arg("--ro-bind-fd")
                .arg(fd.to_string())
                .arg(&file.dest);
            pass.push(fd);
            if let Some(bin) = file.dest.strip_suffix("/rust-lld") {
                // Rustup's lld-wrapper locates itself via host procfs. LLD natively
                // selects its GNU driver when invoked as ld.lld; no procfs needed.
                let gcc_ld = format!("{bin}/gcc-ld");
                builder
                    .arg("--dir")
                    .arg(&gcc_ld)
                    .args(["--symlink", "../rust-lld"])
                    .arg(format!("{gcc_ld}/ld.lld"));
            }
        }
        if self.names.contains_key("rustc") {
            // The dynamic loader cannot rely on /proc/self/exe in this sandbox.
            builder.args(["--setenv", "LD_LIBRARY_PATH", "/opt/harmony-tools/lib"]);
        }
        if self.names.contains_key("bun") {
            builder.args(["--symlink", "bun", "/opt/harmony-tools/bin/bunx"]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs::{self as stdfs, Permissions},
        os::unix::fs::{PermissionsExt, symlink},
        time::SystemTime,
    };
    struct Fixture(std::path::PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = stdfs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> Fixture {
        let name = format!(
            "harmony-home-tools-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(name);
        stdfs::create_dir(&root).unwrap();
        stdfs::set_permissions(&root, Permissions::from_mode(0o700)).unwrap();
        stdfs::create_dir_all(root.join(".local/bin")).unwrap();
        stdfs::create_dir_all(root.join(".bun/bin")).unwrap();
        Fixture(root)
    }
    #[test]
    fn pins_only_selected_native_tools_and_invalidates_changed_instances() {
        let f = fixture();
        stdfs::copy("/usr/bin/true", f.0.join(".bun/bin/bun")).unwrap();
        stdfs::copy("/usr/bin/true", f.0.join(".local/bin/unselected")).unwrap();
        stdfs::write(f.0.join(".local/bin/uvx"), b"#!/bin/sh\n").unwrap();
        stdfs::set_permissions(f.0.join(".local/bin/uvx"), Permissions::from_mode(0o755)).unwrap();
        symlink(".bun/bin/bun", f.0.join(".local/bin/uv")).unwrap();
        let home = home_root(&f.0).unwrap();
        let tools = HomeTools::from_dir(&home);
        assert_eq!(
            tools.names.keys().copied().collect::<Vec<_>>(),
            ["bun", "bunx"]
        );
        assert_eq!(tools.names["bun"], tools.names["bunx"]);
        assert!(tools.unchanged());
        stdfs::set_permissions(f.0.join(".bun/bin/bun"), Permissions::from_mode(0o666)).unwrap();
        assert!(!tools.unchanged());
        assert!(HomeTools::from_dir(&home).names.is_empty());
    }
    #[test]
    fn absent_or_untrusted_installation_dirs_do_not_expose_contents() {
        let f = fixture();
        stdfs::copy("/usr/bin/true", f.0.join(".local/bin/ruff")).unwrap();
        stdfs::set_permissions(f.0.join(".local/bin"), Permissions::from_mode(0o777)).unwrap();
        assert!(
            HomeTools::from_dir(&home_root(&f.0).unwrap())
                .names
                .is_empty()
        );
        assert!(HomeTools::discover(Toolchain::Minimal).names.is_empty());
    }
}
