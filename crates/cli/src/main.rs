use std::{io, path::PathBuf};

use harmony_patch::apply::TrustedWorkspace;

fn main() -> io::Result<()> {
    let trusted = matches!(
        std::env::var("HARMONY_APPLY_PATCH_TRUSTED").as_deref(),
        Ok("1")
    );
    let root = std::env::var_os("HARMONY_APPLY_PATCH_ROOT").map(PathBuf::from);
    let formatter = std::env::var_os("HARMONY_PATCH_RUSTFMT").map(PathBuf::from);
    harmony::serve_with_workspace(
        io::stdin().lock(),
        io::stdout().lock(),
        harmony_websearch::Search::from_environment(),
        TrustedWorkspace::from_opt_in(trusted, root)
            .map(|workspace| workspace.with_formatter(formatter)),
    )
}
