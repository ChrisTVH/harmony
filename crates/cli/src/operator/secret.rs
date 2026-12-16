//! Native Secret broker modes, never registered as model operations.
use std::{
    ffi::{OsStr, OsString},
    io,
};
pub(super) fn run(command: &OsStr, mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    if command == "--operator-secret-sudo-diagnostic" {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The local diagnostic accepts no arguments.",
            ));
        }
        return harmony_secret::local_sudo::process_list();
    }
    #[cfg(target_os = "linux")]
    if command == "--operator-secret-api-session" {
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
        command.to_str(),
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
        if command == "--operator-secret-ssh-scoped-session" {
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
    if command == "--operator-secret-probe" {
        if args.next().is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unexpected probe arguments.",
            ));
        }
        return harmony_secret::probe(io::stdin().lock(), io::stdout().lock());
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "Unknown Secret broker protocol.",
    ))
}
