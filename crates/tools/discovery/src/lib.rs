use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod scope;

pub const SCOPE_ENV: &str = "HARMONY_DISCOVERY_SCOPE";

/// A neutral, scoped subprocess only exposes these read-only operations.
pub fn scoped_operation(operation: &str) -> bool {
    matches!(
        operation,
        "fs.find"
            | "fs.list"
            | "fs.grep_capture"
            | "fs.find_check_delivery"
            | "fs.list_check_delivery"
            | "fs.grep_check_delivery"
    )
}
#[cfg(target_os = "linux")]
mod listing;
#[cfg(target_os = "linux")]
mod review;

pub const LIST: Capability = Capability {
    operation: "fs.list",
    summary: "List a workspace directory without following links.",
    permissions: &["read"],
};

pub const LIST_PREPARE: Capability = Capability {
    operation: "fs.list_prepare",
    summary: "Prepare a single nonrecursive directory page without enumerating it.",
    permissions: &["read"],
};

pub const LIST_APPROVE: Capability = Capability {
    operation: "fs.list_approve",
    summary: "List an exact prepared directory page after operator approval.",
    permissions: &["read"],
};

#[derive(Default)]
pub struct ListReviews {
    #[cfg(target_os = "linux")]
    pending: Option<review::Pending>,
    #[cfg(target_os = "linux")]
    counter: u64,
}

impl ListReviews {
    pub fn clear(&mut self) {
        #[cfg(target_os = "linux")]
        {
            self.pending = None;
        }
    }

    pub fn prepare(&mut self, params: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            review::prepare(self, params)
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

    pub fn approve(&mut self, params: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            review::approve(self, params)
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
}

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

pub const LIST_CHECK_DELIVERY: Capability = Capability {
    operation: "fs.list_check_delivery",
    summary: "Recheck current discovery policy on an exact directory page without listing it again.",
    permissions: &["read"],
};

pub fn list_check_delivery(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        listing::check_delivery(params)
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

pub const FIND_CHECK_DELIVERY: Capability = Capability {
    operation: "fs.find_check_delivery",
    summary: "Recheck current policy on exact discovery paths without searching.",
    permissions: &["read"],
};

pub fn find_check_delivery(params: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        find::check_delivery(params)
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
        grep::capture(params)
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
        grep::check_delivery(params)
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
