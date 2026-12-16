//! Private process modes selected by the local launcher, not by tool requests.
#[cfg(target_os = "linux")]
mod memory;
#[cfg(target_os = "linux")]
mod preferences;
mod secret;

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
        "--operator-memory" => memory::run(args),
        #[cfg(target_os = "linux")]
        "--operator-preferences" => preferences::run(args, false),
        #[cfg(target_os = "linux")]
        "--operator-init-preferences" => preferences::run(args, true),
        "--operator-goals" => {
            harmony::serve_operator_goals(io::stdin().lock(), io::stdout().lock())
        }
        flag if flag.starts_with("--operator-secret-") => secret::run(command, args),
        _ => return None,
    })
}
