//! Select system package directories without mounting the workspace or HOME.

#[path = "home_tools.rs"]
mod home_tools;
pub(crate) use home_tools::HomeTools;

use std::{ffi::OsStr, fs, io, os::unix::fs::MetadataExt, process::Command};

const SYSTEM_PATHS: &[&str] = &[
    "/usr/bin",
    "/usr/include",
    "/usr/lib",
    "/usr/lib64",
    "/usr/libexec",
    "/usr/share",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Toolchain {
    Minimal,
    System,
}

impl Toolchain {
    pub(crate) fn parse(value: Option<&OsStr>) -> Option<Self> {
        match value {
            None => Some(Self::Minimal),
            Some(value) if value == "system" => Some(Self::System),
            _ => None,
        }
    }

    pub(crate) fn verify(self) -> io::Result<()> {
        if self == Self::Minimal {
            return Ok(());
        }
        trusted_directory("/usr")?;
        trusted_directory("/usr/bin")?;
        for path in SYSTEM_PATHS.iter().skip(1) {
            if let Err(error) = trusted_directory(path)
                && error.kind() != io::ErrorKind::NotFound
            {
                return Err(error);
            }
        }
        // Read-only bind mounts include nested mounts. Don't import a tree
        // maintained separately from the distribution's system directories.
        let mounts = fs::read_to_string("/proc/self/mountinfo")?;
        if !mounts.lines().all(|row| {
            row.split_whitespace().nth(4).is_some_and(|mountpoint| {
                !SYSTEM_PATHS.iter().any(|root| {
                    mountpoint == *root
                        || mountpoint
                            .strip_prefix(root)
                            .is_some_and(|suffix| suffix.starts_with('/'))
                })
            })
        }) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(())
    }

    pub(super) fn append_mounts(self, builder: &mut Command, minimal_binaries: &[&str]) {
        if self == Self::System {
            builder.args([
                "--setenv",
                "CARGO_TARGET_DIR",
                "/tmp/harmony/target",
                "--setenv",
                "CARGO_NET_OFFLINE",
                "true",
            ]);
            builder.args(["--ro-bind", "/usr/bin", "/usr/bin"]);
            for path in SYSTEM_PATHS.iter().skip(1) {
                builder.args(["--ro-bind-try", path, path]);
            }
        } else {
            for path in ["/usr/lib", "/usr/lib64"] {
                builder.args(["--ro-bind-try", path, path]);
            }
            for binary in minimal_binaries {
                let path = format!("/usr/bin/{binary}");
                builder.args(["--ro-bind-try", &path, &path]);
            }
        }
    }
}

fn trusted_directory(path: &str) -> io::Result<()> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_dir() || info.uid() != 0 || info.mode() & 0o022 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}
