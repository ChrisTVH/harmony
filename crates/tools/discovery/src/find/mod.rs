use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod engine;

pub const FIND: Capability = Capability {
    operation: "fs.find",
    summary: "Find regular files by a workspace glob, respecting .gitignore.",
    permissions: &["read"],
};

pub fn find(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        engine::find(params)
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

pub const FIND_CHECK_DELIVERY: Capability = Capability {
    operation: "fs.find_check_delivery",
    summary: "Recheck current policy on exact discovery paths without searching.",
    permissions: &["read"],
};

pub fn find_check_delivery(params: Option<Value>) -> Result<Value, Error> {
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
