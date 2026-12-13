use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod listing;

pub const LIST: Capability = Capability {
    operation: "fs.list",
    summary: "List a workspace directory without following links.",
    permissions: &["read"],
};

pub fn list(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        listing::list(params)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = params;
        Err(Error::new(
            "discovery_unavailable",
            "Workspace discovery requires Linux.",
        ))
    }
}

#[cfg(target_os = "linux")]
mod find;
#[cfg(target_os = "linux")]
mod search;

pub const FIND: Capability = Capability {
    operation: "fs.find",
    summary: "Find regular files by a workspace glob, respecting .gitignore.",
    permissions: &["read"],
};

pub fn find(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        find::find(params)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = params;
        Err(Error::new(
            "discovery_unavailable",
            "Workspace discovery requires Linux.",
        ))
    }
}

#[cfg(target_os = "linux")]
mod grep;

pub const GREP: Capability = Capability {
    operation: "fs.grep",
    summary: "Search text by regex or literal with optional context lines.",
    permissions: &["read"],
};

pub fn grep(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        grep::grep(params)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = params;
        Err(Error::new(
            "discovery_unavailable",
            "Workspace discovery requires Linux.",
        ))
    }
}
