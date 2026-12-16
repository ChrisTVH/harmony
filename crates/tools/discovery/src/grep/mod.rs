use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod engine;

pub const GREP: Capability = Capability {
    operation: "fs.grep",
    summary: "Search text by regex or literal with optional context lines.",
    permissions: &["read"],
};

pub fn grep(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        engine::grep(params)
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

pub const GREP_CAPTURE: Capability = Capability {
    operation: "fs.grep_capture",
    summary: "Capture bounded excerpts with source revisions for a continuation.",
    permissions: &["read"],
};

pub const GREP_CHECK_DELIVERY: Capability = Capability {
    operation: "fs.grep_check_delivery",
    summary: "Recheck permissions and revisions before disclosing saved excerpts.",
    permissions: &["read"],
};

pub fn grep_capture(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        engine::capture(params)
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

pub fn grep_check_delivery(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        engine::check_delivery(params)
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
