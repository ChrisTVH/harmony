//! Bounded, read-only access to files beneath the backend working directory.
use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod delegated;
#[cfg(target_os = "linux")]
mod delegated_image;
#[cfg(target_os = "linux")]
pub mod external;
#[cfg(target_os = "linux")]
mod filesystem;
#[cfg(target_os = "linux")]
mod formats;
#[cfg(target_os = "linux")]
mod media;
#[cfg(target_os = "linux")]
mod render;
#[cfg(target_os = "linux")]
mod request;
mod session;

#[cfg(target_os = "linux")]
use formats::{office, pdf, raster};
#[cfg(target_os = "linux")]
use request::{Params, View, invalid, parse_params, validate_params};
pub use session::Reader;

pub const CAPABILITY: Capability = Capability {
    operation: "read.file",
    summary: "Read a bounded text or image page from a workspace file.",
    permissions: &["filesystem_read"],
};

pub const CHECK_DELIVERY: Capability = Capability {
    operation: "read.check_delivery",
    summary: "Recheck current policy before disclosing a transient read without opening the file.",
    permissions: &[],
};

pub fn check_delivery(input: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Delivery {
            path: String,
            view: View,
            reviewed: bool,
        }
        let input: Delivery = serde_json::from_value(input.unwrap_or(Value::Null))
            .map_err(|_| invalid("Expected an exact file delivery scope."))?;
        filesystem::authorize_delivery(&input.path, input.view == View::Image, input.reviewed)?;
        Ok(serde_json::json!({"checked": true}))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = input;
        Err(unavailable())
    }
}

pub const DELEGATED: Capability = Capability {
    operation: "read.delegated",
    summary: "Read a bounded text snapshot without using saved approvals.",
    permissions: &["filesystem_read"],
};

pub fn delegated(input: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        delegated::read(input)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = input;
        Err(unavailable())
    }
}

pub const DELEGATED_IMAGE: Capability = Capability {
    operation: "read.delegated_image",
    summary: "Prepare one bounded static PNG for local review under a named secondary policy.",
    permissions: &["filesystem_read"],
};

pub fn delegated_image(input: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        delegated_image::prepare(input)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = input;
        Err(unavailable())
    }
}

pub const PREPARE: Capability = Capability {
    operation: "read.prepare",
    summary: "Prepare an exact text or visual read awaiting human approval on this connection.",
    permissions: &["filesystem_read"],
};

pub const APPROVE: Capability = Capability {
    operation: "read.approve",
    summary: "Start a prepared read after the trusted host obtained approval.",
    permissions: &["filesystem_read"],
};

pub const CONTINUE: Capability = Capability {
    operation: "read.continue",
    summary: "Read the next fragment of the approved image on the same connection.",
    permissions: &["filesystem_read"],
};

#[cfg(not(target_os = "linux"))]
fn unavailable() -> Error {
    Error::new(
        "read_unavailable",
        "Workspace read is available on Linux only.",
    )
}

/// Perform one independent request. Use a `Reader` to reuse a rendered
/// image across continuation calls.
pub fn read(params: Option<Value>) -> Result<Value, Error> {
    Reader::default().read(params)
}
