//! Private process modes selected by the local launcher, not by tool requests.
#[cfg(target_os = "linux")]
mod memory;
#[cfg(target_os = "linux")]
mod memory_project;
#[cfg(target_os = "linux")]
mod patch_snapshots;
#[cfg(target_os = "linux")]
mod preferences;
mod secret;
#[cfg(target_os = "linux")]
mod workspace;

use std::{
    ffi::{OsStr, OsString},
    io,
};

pub(super) fn dispatch(
    command: Option<&OsStr>,
    args: impl Iterator<Item = OsString>,
) -> Option<io::Result<()>> {
    let command = command?;
    Some(match command.to_str()? {
        #[cfg(target_os = "linux")]
        "--operator-default-workspace" => workspace::run(args),
        #[cfg(target_os = "linux")]
        "--operator-memory" => memory::run(args),
        #[cfg(target_os = "linux")]
        "--operator-bind-memory-project" => memory_project::run(args, true),
        #[cfg(target_os = "linux")]
        "--operator-memory-project" => memory_project::run(args, false),
        #[cfg(target_os = "linux")]
        "--operator-memory-project-preferences" => memory_project::preferences(args),
        #[cfg(target_os = "linux")]
        "--operator-external-raster" => {
            if args.into_iter().next().is_some() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "External raster attachment accepts no arguments.",
                ))
            } else {
                harmony::serve_operator_external_raster(io::stdin().lock(), io::stdout().lock())
            }
        }
        #[cfg(target_os = "linux")]
        "--operator-knowledge" => {
            if args.into_iter().next().is_some() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Knowledge accepts no arguments.",
                ))
            } else {
                harmony::serve_operator_knowledge(io::stdin().lock(), io::stdout().lock())
            }
        }
        #[cfg(target_os = "linux")]
        "--operator-knowledge-maintenance" => {
            if args.into_iter().next().is_some() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Knowledge maintenance accepts no arguments.",
                ))
            } else {
                harmony::serve_operator_knowledge_maintenance(
                    io::stdin().lock(),
                    io::stdout().lock(),
                )
            }
        }
        #[cfg(target_os = "linux")]
        "--operator-preferences" => preferences::run(args, false),
        #[cfg(target_os = "linux")]
        "--operator-init-preferences" => preferences::run(args, true),
        #[cfg(target_os = "linux")]
        "--operator-edit-preferences" => preferences::edit(args),
        #[cfg(target_os = "linux")]
        "--operator-patch-snapshots" => patch_snapshots::run(args),
        #[cfg(target_os = "linux")]
        "--operator-init-websearch-keys" => {
            if args.into_iter().next().is_some() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "WebSearch key setup accepts no arguments.",
                ))
            } else {
                let initialize = || {
                    let home = std::env::var_os("HOME")?;
                    harmony_storage::initialize_websearch_keys(std::path::Path::new(&home)).ok()
                };
                initialize().ok_or_else(|| {
                    io::Error::other("Could not initialize the private WebSearch key file.")
                })
            }
        }
        "--operator-goals" => {
            if args.into_iter().next().is_some() {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Goals accepts no arguments.",
                ))
            } else {
                harmony::serve_operator_goals(io::stdin().lock(), io::stdout().lock())
            }
        }
        flag if flag.starts_with("--operator-secret-") => secret::run(command, args),
        _ => return None,
    })
}
