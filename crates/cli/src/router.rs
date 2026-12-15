use harmony_core::{Capability, Error, Outcome, PROTOCOL_VERSION, Request, Response};
use harmony_patch::apply::TrustedWorkspace;
use harmony_websearch::{Provider, Search};
use serde_json::{Value, json};

const DISCOVERY: Capability = Capability {
    operation: "capabilities",
    summary: "List the available Harmony operations.",
    permissions: &[],
};

type Handler<P> = fn(&mut Router<P>, Option<Value>) -> Result<Value, Error>;

struct Operation<P> {
    capability: Capability,
    handler: Handler<P>,
}

pub(crate) struct Router<P> {
    search: Search<P>,
    workspace: Option<TrustedWorkspace>,
    terminal: harmony_terminal::Terminal,
    reader: harmony_read::Reader,
    #[cfg(target_os = "linux")]
    external: harmony_read::external::ExternalReviews,
    listings: harmony_discovery::ListReviews,
    fetcher: harmony_webfetch::Fetcher,
}

impl<P: Provider> Router<P> {
    // Discovery and dispatch are derived from the same operation list.
    const OPERATIONS: [Operation<P>; 39] = [
        Operation {
            capability: DISCOVERY,
            handler: |_, _| {
                let operations = Self::OPERATIONS.map(|operation| operation.capability);
                Ok(
                    json!({"protocol_version": PROTOCOL_VERSION, "operations": operations.as_slice(), "terminal_review_lifetime": "connection", "terminal_isolation": "bubblewrap-v1", "terminal_wait_without_output": true, "permission_enforcement": "backend-v1"}),
                )
            },
        },
        Operation {
            capability: harmony_status::CAPABILITY,
            handler: |_, _| {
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
            handler: |_, params| check_permission(params),
        },
        Operation {
            capability: Capability {
                operation: "permissions.primary",
                summary: "Return the launch profile and its potentially available actions.",
                permissions: &[],
            },
            handler: |_, params| {
                if params.is_some() {
                    return Err(Error::new(
                        "invalid_request",
                        "The primary profile is selected by the launcher.",
                    ));
                }
                Ok(harmony_core::permissions::LocalPolicy::load()?.primary_catalogue())
            },
        },
        Operation {
            capability: Capability {
                operation: "permissions.delegation_scope",
                summary: "Verify the physical project scope for a named launcher profile.",
                permissions: &[],
            },
            handler: |_, params| delegation_scope(params),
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

    pub(crate) fn new(
        search: Search<P>,
        workspace: Option<TrustedWorkspace>,
        terminal: harmony_terminal::Terminal,
    ) -> Self {
        Self {
            search,
            workspace,
            terminal,
            reader: harmony_read::Reader::default(),
            #[cfg(target_os = "linux")]
            external: harmony_read::external::ExternalReviews::default(),
            listings: harmony_discovery::ListReviews::default(),
            fetcher: harmony_webfetch::Fetcher::default(),
        }
    }

    pub(crate) fn clear_pending_reviews(&mut self) {
        self.listings.clear();
        #[cfg(target_os = "linux")]
        self.external.clear();
    }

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
                "Launch Pi inside a Git project or set HARMONY_READ_ROOT to the specific project directory.",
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
        }
        Response {
            id: Some(request.id),
            outcome: match result {
                Ok(result) => Outcome::Ok { result },
                Err(error) => Outcome::Error { error },
            },
        }
    }

    fn external_text(&mut self, params: Option<Value>, read: bool) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            let (project, _) = project_read_scope().ok_or_else(|| {
                Error::new(
                    "workspace_required",
                    "An explicit project is required for external reads.",
                )
            })?;
            if read {
                self.external.read(&project, params)
            } else {
                self.external.prepare(&project, params)
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (params, read);
            Err(Error::new(
                "read_unavailable",
                "External reads require Linux.",
            ))
        }
    }
}

fn project_read_allowed(operation: &str, patch_root: Option<&std::path::Path>) -> bool {
    if std::env::var_os(harmony_discovery::SCOPE_ENV).is_some() {
        // The discovery backend opens the attested workspace from the neutral cwd.
        return harmony_discovery::scoped_operation(operation);
    }
    let patch = matches!(operation, "patch.preview" | "apply_patch");
    let read = operation.starts_with("read.")
        || matches!(
            operation,
            "fs.list"
                | "fs.list_prepare"
                | "fs.list_approve"
                | "fs.list_check_delivery"
                | "fs.find"
                | "fs.find_check_delivery"
                | "fs.grep"
                | "fs.grep_capture"
                | "fs.grep_check_delivery"
        );
    if !(patch || read)
        || (operation != harmony_read::DELEGATED.operation
            && operation != harmony_discovery::FIND_CHECK_DELIVERY.operation
            && operation != harmony_discovery::LIST_CHECK_DELIVERY.operation
            && operation != harmony_discovery::GREP_CAPTURE.operation
            && operation != harmony_discovery::GREP_CHECK_DELIVERY.operation
            && std::env::var("HARMONY_REQUIRE_READ_ROOT").as_deref() != Ok("1"))
    {
        return true;
    }
    // Leave authorization errors to the patch backend when it is not opted in.
    if patch && patch_root.is_none() {
        return true;
    }
    let Some((root, _)) = project_read_scope() else {
        return false;
    };
    !patch
        || patch_root
            .and_then(|path| path.canonicalize().ok())
            .is_some_and(|path| path.starts_with(&root) && public_project_path(&path))
}

fn public_project_path(path: &std::path::Path) -> bool {
    !harmony_core::workspace::sensitive_path(path)
        && !path
            .components()
            .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
}

pub(crate) fn project_read_scope() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    let root = std::path::PathBuf::from(std::env::var_os("HARMONY_READ_ROOT")?);
    if !root.is_absolute() {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let cwd = std::env::current_dir().ok()?;
    let home = std::path::PathBuf::from(std::env::var_os("HOME")?)
        .canonicalize()
        .ok()?;
    (root.parent().is_some()
        && !home.starts_with(&root)
        && cwd.starts_with(&root)
        && public_project_path(&cwd))
    .then_some((root, cwd))
}

fn delegation_scope(params: Option<Value>) -> Result<Value, Error> {
    if params.is_some() {
        return Err(Error::new(
            "invalid_request",
            "The delegation scope is selected by the launcher.",
        ));
    }
    if !harmony_core::permissions::LocalPolicy::load()?.is_named() {
        return Err(Error::new(
            "permission_denied",
            "Delegation requires a named launcher policy.",
        ));
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        fn identity(path: &std::path::Path) -> Option<[String; 2]> {
            let metadata = path.metadata().ok()?;
            metadata
                .is_dir()
                .then(|| [metadata.dev().to_string(), metadata.ino().to_string()])
        }

        let denied = || {
            Error::new(
                "workspace_required",
                "Could not verify the designated delegation project.",
            )
        };
        let (root, cwd) = project_read_scope().ok_or_else(denied)?;
        let root_identity = identity(&root).ok_or_else(denied)?;
        let cwd_identity = identity(std::path::Path::new(".")).ok_or_else(denied)?;
        if identity(&cwd).as_ref() != Some(&cwd_identity) {
            return Err(denied());
        }
        Ok(json!({
            "root": root.to_str().ok_or_else(denied)?,
            "cwd": cwd.to_str().ok_or_else(denied)?,
            "root_identity": root_identity,
            "cwd_identity": cwd_identity,
        }))
    }
    #[cfg(not(target_os = "linux"))]
    Err(Error::new(
        "workspace_required",
        "Delegation scope verification requires Linux.",
    ))
}

fn check_permission(params: Option<Value>) -> Result<Value, Error> {
    use harmony_core::permissions::{Check, LocalPolicy};
    let input: Check = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Invalid permission check."))?;
    let policy = LocalPolicy::load()?;
    if let Some(limits) = input.secondary {
        return Ok(
            json!({ "effect": policy.secondary_effect(&input.action, &input.resources, &limits) }),
        );
    }
    let effect = policy.effect(&input.action, &input.resources);
    if input.action == "question"
        && input.resources == ["operator"]
        && let Some(standing) = policy.standing_scope("question", "operator")
    {
        return Ok(json!({"effect": effect, "standing": standing}));
    }
    Ok(json!({"effect": effect}))
}
