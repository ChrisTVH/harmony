//! Transport-independent request and response contracts.
mod error;

use serde::{Deserialize, Serialize};

pub use error::Error;

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: String,
    pub version: u32,
    pub operation: String,
    pub params: Option<serde_json::Value>,
    #[serde(default)]
    pub require_policy: bool,
}

#[derive(Serialize)]
pub struct Capability {
    pub operation: &'static str,
    pub summary: &'static str,
    pub permissions: &'static [&'static str],
}

#[derive(Serialize)]
pub struct Response<T> {
    pub id: Option<String>,
    #[serde(flatten)]
    pub outcome: Outcome<T>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome<T> {
    Ok { result: T },
    Error { error: Error },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn root_exports_preserve_the_wire_contract() {
        let request: crate::Request = serde_json::from_value(json!({
            "id": "status", "version": PROTOCOL_VERSION, "operation": "status"
        }))
        .unwrap();
        assert!(!request.require_policy);
        assert!(request.params.is_none());
        assert!(serde_json::from_value::<crate::Request>(json!({
            "id": "status", "version": PROTOCOL_VERSION, "operation": "status", "unexpected": true
        })).is_err());

        let ok = crate::Response {
            id: Some(request.id),
            outcome: crate::Outcome::Ok {
                result: json!({"ready": true}),
            },
        };
        assert_eq!(
            serde_json::to_value(ok).unwrap(),
            json!({
                "id": "status", "status": "ok", "result": {"ready": true}
            })
        );

        let failure = crate::Response::<()> {
            id: None,
            outcome: crate::Outcome::Error {
                error: crate::Error::new("invalid_request", "Invalid request."),
            },
        };
        assert_eq!(
            serde_json::to_value(failure).unwrap(),
            json!({
                "id": null, "status": "error", "error": {"code": "invalid_request", "message": "Invalid request."}
            })
        );
    }
}
