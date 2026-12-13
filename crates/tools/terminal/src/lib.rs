//! Session-scoped local command execution. Pi is not a backend dependency.

#[cfg(target_os = "linux")]
mod process;
#[cfg(target_os = "linux")]
mod supervisor;

use harmony_core::{Capability, Error};
use serde_json::Value;
use std::path::PathBuf;

pub const EXEC: Capability = Capability {
    operation: "terminal.exec_command",
    summary: "Start a command in an opted-in local workspace.",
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
}

impl Terminal {
    pub fn from_opt_in(enabled: bool, root: Option<PathBuf>) -> Self {
        #[cfg(target_os = "linux")]
        if enabled
            && let Some(root) = root.as_ref()
            && root.is_absolute()
            && let Ok(root) = root.canonicalize()
            && root.is_dir()
            && root.parent().is_some()
        {
            return Self {
                inner: supervisor::Supervisor::new(root).ok(),
            };
        }
        #[cfg(not(target_os = "linux"))]
        let _ = (enabled, root);
        Self::default()
    }

    pub fn exec(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(EXEC.operation, params)
    }

    pub fn input(&self, params: Option<Value>) -> Result<Value, Error> {
        self.invoke(INPUT.operation, params)
    }

    fn invoke(&self, operation: &str, params: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        if let Some(inner) = &self.inner {
            return inner.invoke(operation, params);
        }
        let _ = (operation, params);
        Err(Error::new(
            "terminal_disabled",
            "Terminal requires a trusted Linux workspace opt-in.",
        ))
    }
}
