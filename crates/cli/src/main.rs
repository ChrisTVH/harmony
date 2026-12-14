use std::{io, path::PathBuf};

use harmony_patch::apply::TrustedWorkspace;

fn main() -> io::Result<()> {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--operator-goals")) {
        return harmony::serve_operator_goals(io::stdin().lock(), io::stdout().lock());
    }
    let mode = std::env::var("HARMONY_APPLY_PATCH_TRUSTED").ok();
    let root = std::env::var_os("HARMONY_APPLY_PATCH_ROOT").map(PathBuf::from);
    let formatter = std::env::var_os("HARMONY_PATCH_RUSTFMT").map(PathBuf::from);
    let terminal = harmony_terminal::Terminal::from_environment();
    harmony::serve_with_tools(
        io::stdin().lock(),
        io::stdout().lock(),
        harmony_websearch::Search::from_environment(),
        TrustedWorkspace::from_launch_mode(mode.as_deref(), root)
            .map(|workspace| workspace.with_formatter(formatter)),
        terminal,
    )
}
