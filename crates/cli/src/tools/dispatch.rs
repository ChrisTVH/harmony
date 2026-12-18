//! Request checks, review lifetimes and invocation of registered operations.
use super::Session;
use crate::project_scope::project_read_allowed;
use harmony_core::{Error, Outcome, PROTOCOL_VERSION, Request, Response};
use harmony_patch::apply::TrustedWorkspace;
use harmony_websearch::Provider;
use serde_json::Value;

impl<P: Provider> Session<P> {
    pub(crate) fn dispatch(&mut self, request: Request) -> Response<Value> {
        if request.version != PROTOCOL_VERSION
            || request.operation != harmony_discovery::LIST_APPROVE.operation
        {
            self.listings.clear();
        }
        #[cfg(target_os = "linux")]
        if request.operation != "external.read" {
            self.external.clear();
        }
        #[cfg(target_os = "linux")]
        if !matches!(
            request.operation.as_str(),
            "external.patch_apply" | "external.terminal_run"
        ) {
            self.external_pilot.clear();
        }
        let result = if request.version != PROTOCOL_VERSION {
            Err(Error::new(
                "unsupported_version",
                "Unsupported protocol version.",
            ))
        } else if request.require_policy && std::env::var_os("HARMONY_PERMISSION_RULES").is_none() {
            Err(Error::new(
                "permission_policy_required",
                "A local policy is required for this request.",
            ))
        } else if (request.operation == harmony_patch::apply::CAPABILITY.operation
            || request.operation.starts_with("terminal."))
            && request.id.len() > 256
        {
            // Bound response IDs before writing so the result fits the frame.
            Err(Error::new(
                "invalid_request",
                "Mutation and terminal IDs must be at most 256 UTF-8 bytes.",
            ))
        } else if (request.operation.starts_with("read.")
            || request.operation.starts_with("webfetch.")
            || request.operation.starts_with("external.")
            || request.operation == harmony_discovery::GREP_CAPTURE.operation)
            && request.id.len() > 256
        {
            Err(Error::new(
                "invalid_request",
                "Read, web fetch and grep capture IDs must be at most 256 UTF-8 bytes.",
            ))
        } else if !project_read_allowed(
            &request.operation,
            self.workspace.as_ref().map(TrustedWorkspace::root),
        ) {
            Err(Error::new(
                "workspace_required",
                "Launch Pi in a specific working directory or set HARMONY_READ_ROOT to the intended project directory.",
            ))
        } else if let Some(operation) = Self::OPERATIONS
            .into_iter()
            .find(|operation| operation.capability.operation == request.operation)
        {
            (operation.handler)(self, request.params)
        } else {
            Err(Error::new(
                "unknown_operation",
                "Unknown Harmony operation.",
            ))
        };
        #[cfg(target_os = "linux")]
        if result.is_err() {
            self.external.clear();
            self.external_pilot.clear();
        }
        Response {
            id: Some(request.id),
            outcome: match result {
                Ok(result) => Outcome::Ok { result },
                Err(error) => Outcome::Error { error },
            },
        }
    }
}
