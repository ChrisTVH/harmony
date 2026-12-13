use harmony_core::{Capability, PROTOCOL_VERSION};
use serde::Serialize;

pub const CAPABILITY: Capability = Capability {
    operation: "status",
    summary: "Report whether Harmony is responding.",
    permissions: &[],
};

#[derive(Serialize)]
pub struct Status {
    ready: bool,
    protocol_version: u32,
}

pub fn status() -> Status {
    Status {
        ready: true,
        protocol_version: PROTOCOL_VERSION,
    }
}
