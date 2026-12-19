//! Session-scoped local command execution. Pi is not a backend dependency.

#[cfg(target_os = "linux")]
mod isolation;
#[cfg(target_os = "linux")]
mod network;
#[cfg(target_os = "linux")]
#[doc(hidden)]
pub use network::run_bridge as run_registry_bridge;
#[cfg(target_os = "linux")]
mod process;
#[cfg(target_os = "linux")]
mod snapshot_worker;
#[cfg(target_os = "linux")]
mod supervisor;
#[cfg(target_os = "linux")]
mod workdir;

use harmony_core::{Capability, Error};
use serde_json::Value;
use std::path::PathBuf;

pub const EXEC: Capability = Capability {
    operation: "terminal.exec_command",
    summary: "Start a command in an opted-in local workspace.",
    permissions: &["process"],
};
pub const PREPARE: Capability = Capability {
    operation: "terminal.prepare",
    summary: "Pin and preview an exact command and working directory without running it.",
    permissions: &["process"],
};
pub const CHECK_PREPARED: Capability = Capability {
    operation: "terminal.check_prepared",
    summary: "Recheck the policy for a connection's prepared command without executing it.",
    permissions: &["process"],
};
pub const EXEC_PREPARED: Capability = Capability {
    operation: "terminal.exec_prepared",
    summary: "Start an exact, previously prepared terminal command once.",
    permissions: &["process"],
};
pub const DISCARD: Capability = Capability {
    operation: "terminal.discard_prepared",
    summary: "Release a prepared command without executing it.",
    permissions: &["process"],
};
pub const STATUS: Capability = Capability {
    operation: "terminal.status",
    summary: "Observe the state and exit code of one command without consuming output.",
    permissions: &["process"],
};

pub const TAKE_STDOUT: Capability = Capability {
    operation: "terminal.take_stdout",
    summary: "Take bounded UTF-8 stdout from a successful command prepared for scratch capture.",
    permissions: &["process"],
};

pub const STOP: Capability = Capability {
    operation: "terminal.stop",
    summary: "Stop one command without reading its output.",
    permissions: &["process"],
};

pub const INPUT: Capability = Capability {
    operation: "terminal.write_stdin",
    summary: "Write, poll, close pipe input, or cancel an existing command session.",
    permissions: &["process"],
};

#[derive(Default)]
pub struct Terminal {
    #[cfg(target_os = "linux")]
    inner: Option<supervisor::Supervisor>,
    #[cfg(target_os = "linux")]
    trusted: bool,
    #[cfg(target_os = "linux")]
    external: bool,
}

impl Terminal {
    pub fn from_environment() -> Self {
        let root = std::env::var_os("HARMONY_TERMINAL_ROOT").map(PathBuf::from);
        let toolchain = std::env::var_os("HARMONY_TERMINAL_TOOLCHAIN");
        match std::env::var("HARMONY_TERMINAL_MODE") {
            Err(std::env::VarError::NotPresent) if toolchain.is_none() => Self::from_opt_in(
                std::env::var("HARMONY_TERMINAL_TRUSTED").as_deref() == Ok("1"),
                root,
            ),
            Ok(mode) if mode == "isolated" => {
                #[cfg(target_os = "linux")]
                {
                    let files = match std::env::var("HARMONY_TERMINAL_FILES") {
                        Ok(v) => Some(v),
                        Err(std::env::VarError::NotPresent) => None,
                        Err(_) => return Self::default(),
                    };
                    if let Some(toolchain) = isolation::Toolchain::parse(toolchain.as_deref())
                        && let Ok(selection) =
                            isolation::Selection::parse(files.as_deref(), toolchain)
                    {
                        return Self::from_profile(root, Some(selection));
                    }
                }
                Self::default()
            }
            _ => Self::default(),
        }
    }

    pub fn from_opt_in(enabled: bool, root: Option<PathBuf>) -> Self {
        #[cfg(target_os = "linux")]
        if enabled {
            return Self::from_profile(root, None);
        }
        #[cfg(not(target_os = "linux"))]
        let _ = (enabled, root);
        Self::default()
    }

    #[cfg(target_os = "linux")]
    fn from_profile(root: Option<PathBuf>, selection: Option<isolation::Selection>) -> Self {
        if let Some(root) = root.as_ref()
            && root.is_absolute()
            && let Ok(root) = root.canonicalize()
            && root.is_dir()
            && root.parent().is_some()
        {
            return Self {
                trusted: selection.is_none(),
                external: false,
                inner: supervisor::Supervisor::new(root, selection).ok(),
            };
        }
        Self::default()
    }

    #[cfg(target_os = "linux")]
    pub fn external_copy_profile(project: &std::path::Path) -> Result<Self, Error> {
        let selection = isolation::Selection::parse(None, isolation::Toolchain::Minimal)
            .map_err(|_| external_unavailable())?;
        let mut terminal = Self::from_profile(Some(project.to_owned()), Some(selection));
        if terminal.inner.is_none() {
            return Err(external_unavailable());
        }
        terminal.external = true;
        Ok(terminal)
    }

    #[cfg(target_os = "linux")]
    pub fn prepare_external_copies(
        &self,
        command: &str,
        external_dir: &std::path::Path,
        inputs: Vec<(String, String)>,
    ) -> Result<Value, Error> {
        if !self.external {
            return Err(external_unavailable());
        }
        self.inner
            .as_ref()
            .ok_or_else(external_unavailable)?
            .prepare_external(command, external_dir.to_owned(), inputs)
    }

    #[cfg(target_os = "linux")]
    pub fn exec_external_prepared(&self, ticket: &str) -> Result<Value, Error> {
        if !self.external {
            return Err(external_unavailable());
        }
        self.inner
            .as_ref()
            .ok_or_else(external_unavailable)?
            .invoke(
                EXEC_PREPARED.operation,
                Some(serde_json::json!({"ticket": ticket, "wait_without_output": true})),
            )
    }

    pub fn exec(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(EXEC.operation, params)
    }

    pub fn prepare(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(PREPARE.operation, params)
    }

    pub fn check_prepared(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(CHECK_PREPARED.operation, params)
    }

    pub fn exec_prepared(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(EXEC_PREPARED.operation, params)
    }

    pub fn discard_prepared(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(DISCARD.operation, params)
    }

    pub fn status(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(STATUS.operation, params)
    }

    pub fn take_stdout(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(TAKE_STDOUT.operation, params)
    }

    pub fn stop(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(STOP.operation, params)
    }

    pub fn input(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(INPUT.operation, params)
    }

    fn invoke(&self, operation: &str, params: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        if let Some(inner) = &self.inner {
            if self.external
                && !matches!(
                    operation,
                    "terminal.check_prepared" | "terminal.discard_prepared"
                )
            {
                return Err(external_unavailable());
            }
            if self.trusted && operation != STOP.operation && operator_credentials_present() {
                return Err(Error::new(
                    "terminal_requires_isolation",
                    "The private WebSearch key file requires isolated Terminal. Trusted commands have normal access to the operator's files.",
                ));
            }
            return inner.invoke(operation, params);
        }
        let _ = (operation, params);
        Err(Error::new(
            "terminal_disabled",
            "Terminal requires a valid isolated or trusted Linux workspace configuration.",
        ))
    }
}

#[cfg(target_os = "linux")]
fn operator_credentials_present() -> bool {
    let Some(home) = std::env::var_os("HOME") else {
        return false;
    };
    !matches!(
        std::fs::symlink_metadata(PathBuf::from(home).join(".pi/harmony/websearch-keys.toml")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    )
}

#[cfg(target_os = "linux")]
fn external_unavailable() -> Error {
    Error::new(
        "terminal_isolation_unavailable",
        "External Terminal requires an isolated copy profile.",
    )
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn external_profile_exposes_no_generic_command_or_process_io() {
        let project = std::env::current_dir().unwrap();
        let terminal = Terminal::external_copy_profile(&project).ok().unwrap();
        for operation in [
            EXEC,
            PREPARE,
            EXEC_PREPARED,
            STATUS,
            TAKE_STDOUT,
            INPUT,
            STOP,
        ] {
            assert_eq!(
                terminal
                    .invoke(operation.operation, Some(json!({})))
                    .unwrap_err()
                    .code,
                "terminal_isolation_unavailable"
            );
        }
        assert!(
            Terminal::default()
                .exec_external_prepared("not-a-ticket")
                .is_err()
        );
        assert!(terminal.exec_external_prepared("not-a-ticket").is_err());
        assert!(
            terminal
                .prepare_external_copies("printf fixture", &project, vec![])
                .is_err()
        );
    }
}
