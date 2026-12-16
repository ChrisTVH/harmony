mod operator;

use std::io;

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    if let Some(result) = operator::dispatch(command.as_deref(), args) {
        return result;
    }
    serve_tools()
}

fn serve_tools() -> io::Result<()> {
    let mode = std::env::var("HARMONY_APPLY_PATCH_TRUSTED").ok();
    let root = std::env::var_os("HARMONY_APPLY_PATCH_ROOT").map(std::path::PathBuf::from);
    let formatter = std::env::var_os("HARMONY_PATCH_RUSTFMT").map(std::path::PathBuf::from);
    let terminal = harmony_terminal::Terminal::from_environment();
    harmony::serve_with_tools(
        io::stdin().lock(),
        io::stdout().lock(),
        harmony_websearch::Search::from_environment(),
        harmony_patch::apply::TrustedWorkspace::from_launch_mode(mode.as_deref(), root)
            .map(|workspace| workspace.with_formatter(formatter)),
        terminal,
    )
}
