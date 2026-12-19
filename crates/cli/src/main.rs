mod operator;

use std::{
    ffi::OsStr,
    io::{self, IsTerminal, Write},
};

const INTRO: &str = "Harmony — local tool backend for Pi\n\n\
    Start Pi with `pi` to use Harmony interactively.\n\
    For integrations, send JSON Lines requests on stdin.\n";
const SHORT_HELP: &str = "Run `harmony --help` for details.\n";
const FULL_HELP: &str = r#"
Usage:
  harmony            Serve JSON Lines on stdin and stdout
  harmony -h, --help Show this help

Example:
  printf '%s\n' '{"id":"ready","version":1,"operation":"status"}' | harmony
"#;

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    #[cfg(target_os = "linux")]
    if command.as_deref() == Some(OsStr::new("--terminal-registry-bridge")) {
        return harmony_terminal::run_registry_bridge(std::env::args_os());
    }
    match command.as_deref() {
        Some(flag) if flag == OsStr::new("--help") || flag == OsStr::new("-h") => {
            if args.next().is_some() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Help accepts no arguments.",
                ));
            }
            return show_help(FULL_HELP);
        }
        None if io::stdin().is_terminal() && io::stdout().is_terminal() => {
            return show_help(SHORT_HELP);
        }
        _ => {}
    }
    if let Some(result) = operator::dispatch(command.as_deref(), args) {
        return result;
    }
    if command.is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unknown option. Run harmony --help.",
        ));
    }
    serve_tools()
}

fn show_help(details: &str) -> io::Result<()> {
    let mut output = io::stdout().lock();
    output.write_all(INTRO.as_bytes())?;
    output.write_all(details.as_bytes())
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
