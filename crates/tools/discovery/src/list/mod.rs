use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod engine;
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
        engine::list(params)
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
