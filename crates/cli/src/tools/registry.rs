//! Single registry for capability discovery and dispatch; order is part of the wire.
use super::{Session, permissions};
use crate::project_scope;
use harmony_core::{Capability, Error, PROTOCOL_VERSION};
use harmony_websearch::Provider;
use serde_json::{Value, json};
const DISCOVERY: Capability = Capability {
    operation: "capabilities",
    summary: "List the available Harmony operations.",
    permissions: &[],
};

fn no_arguments(params: Option<Value>) -> Result<(), Error> {
    if params.is_none_or(|value| value.as_object().is_some_and(|fields| fields.is_empty())) {
        Ok(())
    } else {
        Err(Error::new(
            "invalid_request",
            "This operation accepts no arguments.",
        ))
    }
}

type Handler<P> = fn(&mut Session<P>, Option<Value>) -> Result<Value, Error>;

pub(super) struct Operation<P> {
    pub(super) capability: Capability,
    pub(super) handler: Handler<P>,
}

impl<P: Provider> Session<P> {
    // Discovery and dispatch are derived from the same operation list.
    pub(super) const OPERATIONS: [Operation<P>; 42 + 5 * cfg!(target_os = "linux") as usize] = [
        Operation {
            capability: DISCOVERY,
            handler: |_, params| {
                no_arguments(params)?;
                let operations = Self::OPERATIONS.map(|operation| operation.capability);
                let mut result = json!({"protocol_version": PROTOCOL_VERSION, "operations": operations.as_slice(), "terminal_review_lifetime": "connection", "terminal_isolation": "bubblewrap-v1", "terminal_wait_without_output": true, "permission_enforcement": "backend-v1"});
                if cfg!(target_os = "linux") {
                    result["terminal_network"] = json!("scoped-proxy-v1");
                    result["terminal_toolchain"] = json!("system-v1");
                    result["terminal_saved_review"] = json!("fresh-review-v1");
                }
                Ok(result)
            },
        },
        Operation {
            capability: harmony_status::CAPABILITY,
            handler: |_, params| {
                no_arguments(params)?;
                harmony_core::permissions::LocalPolicy::load()?
                    .unprompted("status", &["backend"])?;
                Ok(json!(harmony_status::status()))
            },
        },
        Operation {
            capability: harmony_websearch::PROVIDERS,
            handler: |router, _| Ok(json!({"providers": router.search.providers()})),
        },
        Operation {
            capability: harmony_websearch::QUERY,
            handler: |router, params| Ok(json!(router.search.query(params).map_err(Error::from)?)),
        },
        Operation {
            capability: harmony_webfetch::PREPARE,
            handler: |_, params| harmony_webfetch::prepare(params),
        },
        Operation {
            capability: harmony_webfetch::FETCH,
            handler: |router, params| router.fetcher.fetch(params),
        },
        Operation {
            capability: harmony_webfetch::NEXT,
            handler: |router, params| router.fetcher.next(params),
        },
        Operation {
            capability: harmony_patch::syntax::CAPABILITY,
            handler: |_, params| {
                harmony_core::permissions::LocalPolicy::load()?
                    .unprompted("patch.syntax", &["patch"])?;
                Ok(json!(harmony_patch::syntax::check(params)?))
            },
        },
        #[cfg(target_os = "linux")]
        Operation {
            capability: harmony_patch::scratch::CAPABILITY,
            handler: |_, params| harmony_patch::scratch::plan(params),
        },
        Operation {
            capability: harmony_patch::apply::PREVIEW,
            handler: |router, params| {
                Ok(json!(harmony_patch::apply::preview(
                    router.workspace.as_ref(),
                    params
                )?))
            },
        },
        Operation {
            capability: harmony_patch::apply::CAPABILITY,
            handler: |router, params| {
                Ok(json!(harmony_patch::apply::apply(
                    router.workspace.as_ref(),
                    params
                )?))
            },
        },
        Operation {
            capability: harmony_terminal::EXEC,
            handler: |router, params| router.terminal.exec(params),
        },
        Operation {
            capability: harmony_terminal::PREPARE,
            handler: |router, params| router.terminal.prepare(params),
        },
        Operation {
            capability: harmony_terminal::CHECK_PREPARED,
            handler: |router, params| router.terminal.check_prepared(params),
        },
        Operation {
            capability: harmony_terminal::EXEC_PREPARED,
            handler: |router, params| router.terminal.exec_prepared(params),
        },
        Operation {
            capability: harmony_terminal::DISCARD,
            handler: |router, params| router.terminal.discard_prepared(params),
        },
        Operation {
            capability: harmony_terminal::STATUS,
            handler: |router, params| router.terminal.status(params),
        },
        Operation {
            capability: harmony_terminal::TAKE_STDOUT,
            handler: |router, params| router.terminal.take_stdout(params),
        },
        Operation {
            capability: harmony_terminal::STOP,
            handler: |router, params| router.terminal.stop(params),
        },
        Operation {
            capability: harmony_terminal::INPUT,
            handler: |router, params| router.terminal.input(params),
        },
        Operation {
            capability: Capability {
                operation: "external.prepare",
                summary: "Review one text file in the launcher's separate external directory.",
                permissions: &["filesystem_read"],
            },
            handler: |router, params| router.external_text(params, false),
        },
        Operation {
            capability: Capability {
                operation: "external.read",
                summary: "Read the reviewed external text file without widening workspace access.",
                permissions: &["filesystem_read"],
            },
            handler: |router, params| router.external_text(params, true),
        },
        #[cfg(target_os = "linux")]
        Operation {
            capability: Capability {
                operation: "external.patch_prepare",
                summary: "Review one text update in the trusted external Patch pilot.",
                permissions: &["filesystem_read"],
            },
            handler: |router, params| router.external_pilot.prepare_patch(params),
        },
        #[cfg(target_os = "linux")]
        Operation {
            capability: Capability {
                operation: "external.patch_apply",
                summary: "Apply one reviewed external text update on its original file.",
                permissions: &["write"],
            },
            handler: |router, params| router.external_pilot.run_patch(params),
        },
        #[cfg(target_os = "linux")]
        Operation {
            capability: Capability {
                operation: "external.terminal_prepare",
                summary: "Review one isolated external command and its selected read-only copies.",
                permissions: &["process"],
            },
            handler: |router, params| router.external_pilot.prepare_terminal(params),
        },
        #[cfg(target_os = "linux")]
        Operation {
            capability: Capability {
                operation: "external.terminal_run",
                summary: "Run one reviewed foreground command with sealed external text copies.",
                permissions: &["process"],
            },
            handler: |router, params| router.external_pilot.run_terminal(params),
        },
        Operation {
            capability: harmony_read::CAPABILITY,
            handler: |router, params| router.reader.read(params),
        },
        Operation {
            capability: harmony_discovery::LIST,
            handler: |_, params| harmony_discovery::list(params),
        },
        Operation {
            capability: harmony_discovery::LIST_PREPARE,
            handler: |router, params| router.listings.prepare(params),
        },
        Operation {
            capability: harmony_discovery::LIST_APPROVE,
            handler: |router, params| router.listings.approve(params),
        },
        Operation {
            capability: harmony_discovery::LIST_CHECK_DELIVERY,
            handler: |_, params| harmony_discovery::list_check_delivery(params),
        },
        Operation {
            capability: harmony_discovery::FIND,
            handler: |_, params| harmony_discovery::find(params),
        },
        Operation {
            capability: harmony_discovery::FIND_CHECK_DELIVERY,
            handler: |_, params| harmony_discovery::find_check_delivery(params),
        },
        Operation {
            capability: harmony_discovery::GREP,
            handler: |_, params| harmony_discovery::grep(params),
        },
        Operation {
            capability: harmony_discovery::GREP_CAPTURE,
            handler: |_, params| harmony_discovery::grep_capture(params),
        },
        Operation {
            capability: harmony_discovery::GREP_CHECK_DELIVERY,
            handler: |_, params| harmony_discovery::grep_check_delivery(params),
        },
        Operation {
            capability: Capability {
                operation: "permissions.check",
                summary: "Evaluate the local primary Pi policy; does not authorize an operation.",
                permissions: &[],
            },
            handler: |_, params| permissions::check(params),
        },
        Operation {
            capability: Capability {
                operation: "permissions.profile_exists",
                summary: "Check a single configured profile without granting authority.",
                permissions: &[],
            },
            handler: |_, params| permissions::profile_exists(params),
        },
        Operation {
            capability: Capability {
                operation: "permissions.primary",
                summary: "Return the launch profile and its potentially available actions.",
                permissions: &[],
            },
            handler: |_, params| permissions::primary(params),
        },
        Operation {
            capability: Capability {
                operation: "permissions.delegation_scope",
                summary: "Verify the physical project scope for a named launcher profile.",
                permissions: &[],
            },
            handler: |_, params| project_scope::delegation_scope(params),
        },
        Operation {
            capability: harmony_checks::JSON_SYNTAX,
            handler: |_, params| harmony_checks::json_syntax(params),
        },
        Operation {
            capability: harmony_read::CHECK_DELIVERY,
            handler: |_, params| harmony_read::check_delivery(params),
        },
        Operation {
            capability: harmony_read::DELEGATED,
            handler: |_, params| harmony_read::delegated(params),
        },
        Operation {
            capability: harmony_read::DELEGATED_IMAGE,
            handler: |_, params| harmony_read::delegated_image(params),
        },
        Operation {
            capability: harmony_read::PREPARE,
            handler: |router, params| router.reader.prepare(params),
        },
        Operation {
            capability: harmony_read::APPROVE,
            handler: |router, params| router.reader.approve(params),
        },
        Operation {
            capability: harmony_read::CONTINUE,
            handler: |router, params| router.reader.continue_image(params),
        },
    ];
}
