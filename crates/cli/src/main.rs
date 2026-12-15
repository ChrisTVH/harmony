use std::{io, path::PathBuf};

use harmony_patch::apply::TrustedWorkspace;

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    #[cfg(target_os = "linux")]
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-memory")) {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Memory accepts no arguments.",
            ));
        }
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Memory requires operator HOME.",
                )
            })?;
        return harmony_memory::serve(&home, io::stdin().lock(), io::stdout().lock());
    }
    #[cfg(target_os = "linux")]
    if command
        .as_deref()
        .is_some_and(|arg| arg == "--operator-preferences" || arg == "--operator-init-preferences")
    {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Preferences accepts no arguments.",
            ));
        }
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let initialize =
            command.as_deref() == Some(std::ffi::OsStr::new("--operator-init-preferences"));
        let (source, preferences, diagnostic) =
            harmony_storage::inspect_preferences(home.as_deref(), initialize);
        return serde_json::to_writer(
            io::stdout().lock(),
            &serde_json::json!({
                "source": source, "approvals": preferences.approvals,
            "tools": preferences.tools, "harness": preferences.harness,
                "features": preferences.features,
                "projects": preferences.projects, "diagnostic": diagnostic,
            }),
        )
        .map_err(io::Error::other);
    }
    #[cfg(target_os = "linux")]
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-sudo-diagnostic")) {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The local diagnostic accepts no arguments.",
            ));
        }
        return harmony_secret::local_sudo::process_list();
    }
    #[cfg(target_os = "linux")]
    if command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-api-session")) {
        let binding = args
            .next()
            .and_then(|value| value.into_string().ok())
            .filter(|_| args.next().is_none())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "Expected one launch binding.")
            })?;
        return harmony_secret::api::run(&binding);
    }
    #[cfg(target_os = "linux")]
    if matches!(
        command.as_deref().and_then(std::ffi::OsStr::to_str),
        Some("--operator-secret-ssh" | "--operator-secret-ssh-scoped-session")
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
        if command.as_deref() == Some(std::ffi::OsStr::new("--operator-secret-ssh-scoped-session"))
        {
            let access = args
                .next()
                .and_then(|value| harmony_secret::ssh::SessionAccess::parse(value.to_str()?))
                .ok_or_else(invalid)?;
            let commands = args
                .take(9)
                .map(|value| value.into_string().map_err(|_| invalid()))
                .collect::<io::Result<Vec<_>>>()?;
            return harmony_secret::ssh::command_session(
                &endpoint,
                &user,
                &fingerprint,
                &commands,
                access,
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
    if command
        .as_deref()
        .and_then(std::ffi::OsStr::to_str)
        .is_some_and(|flag| flag.starts_with("--operator-secret-"))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unknown Secret broker protocol.",
        ));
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
