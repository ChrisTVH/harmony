use std::{io, path::PathBuf};

use harmony_patch::apply::TrustedWorkspace;

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    #[cfg(target_os = "linux")]
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-sudo-processes")) {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The local diagnostic accepts no arguments.",
            ));
        }
        return harmony_secret::local_sudo::process_list(io::stdin().lock(), io::stdout().lock());
    }
    #[cfg(target_os = "linux")]
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-api")) {
        let binding = args
            .next()
            .and_then(|value| value.into_string().ok())
            .filter(|_| args.next().is_none())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "Expected one launch binding.")
            })?;
        return harmony_secret::api::run(&binding, io::stdin().lock(), io::stdout().lock());
    }
    #[cfg(target_os = "linux")]
    if matches!(
        command.as_deref().and_then(std::ffi::OsStr::to_str),
        Some(
            "--operator-secret-ssh"
                | "--operator-secret-ssh-session"
                | "--operator-secret-ssh-workspace"
        )
    ) {
        let invalid =
            || io::Error::new(io::ErrorKind::InvalidInput, "Invalid SSH target arguments.");
        let endpoint = args
            .next()
            .and_then(|value| value.into_string().ok())
            .ok_or_else(invalid)?;
        let user = args
            .next()
            .and_then(|value| value.into_string().ok())
            .ok_or_else(invalid)?;
        let fingerprint = args
            .next()
            .and_then(|value| value.into_string().ok())
            .ok_or_else(invalid)?;
        let workspace =
            command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-ssh-workspace"));
        if workspace
            || command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-ssh-session"))
        {
            let commands = args
                .take(9)
                .map(|value| value.into_string().map_err(|_| invalid()))
                .collect::<io::Result<Vec<_>>>()?;
            return harmony_secret::ssh::command_session(
                &endpoint,
                &user,
                &fingerprint,
                &commands,
                workspace,
                io::stdin().lock(),
                io::stdout().lock(),
            );
        }
        if args.next().is_some() {
            return Err(invalid());
        }
        return harmony_secret::ssh::check(
            &endpoint,
            &user,
            &fingerprint,
            io::stdin().lock(),
            io::stdout().lock(),
        );
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-probe")) {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unexpected probe arguments.",
            ));
        }
        return harmony_secret::probe(io::stdin().lock(), io::stdout().lock());
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-goals")) {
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
