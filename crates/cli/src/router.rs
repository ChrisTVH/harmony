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
    listings: harmony_discovery::ListReviews,
    fetcher: harmony_webfetch::Fetcher,
}

impl<P: Provider> Router<P> {
    // Discovery and dispatch are derived from the same operation list.
    const OPERATIONS: [Operation<P>; 27] = [
        Operation {
            capability: DISCOVERY,
            handler: |_, _| {
                let operations = Self::OPERATIONS.map(|operation| operation.capability);
                Ok(
                    json!({"protocol_version": PROTOCOL_VERSION, "operations": operations, "terminal_review_lifetime": "connection", "terminal_isolation": "bubblewrap-v1", "permission_enforcement": "backend-v1"}),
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
            capability: harmony_terminal::EXEC_PREPARED,
            handler: |router, params| router.terminal.exec_prepared(params),
        },
        Operation {
            capability: harmony_terminal::DISCARD,
            handler: |router, params| router.terminal.discard_prepared(params),
        },
        Operation {
            capability: harmony_terminal::INPUT,
            handler: |router, params| router.terminal.input(params),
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
            capability: harmony_discovery::FIND,
            handler: |_, params| harmony_discovery::find(params),
        },
        Operation {
            capability: harmony_discovery::GREP,
            handler: |_, params| harmony_discovery::grep(params),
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
            listings: harmony_discovery::ListReviews::default(),
            fetcher: harmony_webfetch::Fetcher::default(),
        }
    }

    pub(crate) fn clear_list_review(&mut self) {
        self.listings.clear();
    }

    pub(crate) fn dispatch(&mut self, request: Request) -> Response<Value> {
        if request.version != PROTOCOL_VERSION
            || request.operation != harmony_discovery::LIST_APPROVE.operation
        {
            self.clear_list_review();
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
            || request.operation.starts_with("webfetch."))
            && request.id.len() > 256
        {
            Err(Error::new(
                "invalid_request",
                "Read and web fetch IDs must be at most 256 UTF-8 bytes.",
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
        Response {
            id: Some(request.id),
            outcome: match result {
                Ok(result) => Outcome::Ok { result },
                Err(error) => Outcome::Error { error },
            },
        }
    }
}

fn project_read_allowed(operation: &str, patch_root: Option<&std::path::Path>) -> bool {
    let patch = matches!(operation, "patch.preview" | "apply_patch");
    let read = operation.starts_with("read.")
        || matches!(
            operation,
            "fs.list" | "fs.list_prepare" | "fs.list_approve" | "fs.find" | "fs.grep"
        );
    if !(patch || read)
        || (operation != harmony_read::DELEGATED.operation
            && std::env::var("HARMONY_REQUIRE_READ_ROOT").as_deref() != Ok("1"))
    {
        return true;
    }
    // Leave authorization errors to the patch backend when it is not opted in.
    if patch && patch_root.is_none() {
        return true;
    }
    let Some(root) = std::env::var_os("HARMONY_READ_ROOT").map(std::path::PathBuf::from) else {
        return false;
    };
    if !root.is_absolute() {
        return false;
    }
    let (Ok(root), Ok(cwd)) = (root.canonicalize(), std::env::current_dir()) else {
        return false;
    };
    let Some(home) = std::env::var_os("HOME").and_then(|path| std::fs::canonicalize(path).ok())
    else {
        return false;
    };
    let public = |path: &std::path::Path| {
        !harmony_core::workspace::sensitive_path(path)
            && !path
                .components()
                .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
    };
    let within = |path: &std::path::Path| path.starts_with(&root) && public(path);
    root.parent().is_some()
        && !home.starts_with(&root)
        && within(&cwd)
        && (!patch
            || patch_root
                .and_then(|path| path.canonicalize().ok())
                .is_some_and(|path| within(&path)))
}

fn check_permission(params: Option<Value>) -> Result<Value, Error> {
    use harmony_core::permissions::{Check, LocalPolicy};
    let input: Check = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Invalid permission check."))?;
    let policy = LocalPolicy::load()?;
    let effect = policy.effect(&input.action, &input.resources);
    if input.action == "question"
        && input.resources == ["operator"]
        && let Some(standing) = policy.standing_scope("question", "operator")
    {
        return Ok(json!({"effect": effect, "standing": standing}));
    }
    Ok(json!({"effect": effect}))
}
