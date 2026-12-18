//! Private host-selected process for one bounded Patch snapshot request.
use std::{ffi::OsString, io, path::PathBuf};

pub(super) fn run(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    if args.next().is_some() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let mode = std::env::var("HARMONY_APPLY_PATCH_TRUSTED").ok();
    let root = std::env::var_os("HARMONY_APPLY_PATCH_ROOT").map(PathBuf::from);
    let formatter = std::env::var_os("HARMONY_PATCH_RUSTFMT").map(PathBuf::from);
    let workspace = harmony_patch::apply::TrustedWorkspace::from_launch_mode(mode.as_deref(), root)
        .map(|workspace| workspace.with_formatter(formatter));
    harmony::serve_operator_patch_snapshots(
        io::stdin().lock(),
        io::stdout().lock(),
        workspace,
        &home,
    )
}
