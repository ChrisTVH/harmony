use harmony_core::{Capability, Error, Outcome, PROTOCOL_VERSION, Request, Response};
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
}

impl<P: Provider> Router<P> {
    // Discovery and dispatch are derived from the same operation list.
    const OPERATIONS: [Operation<P>; 4] = [
        Operation {
            capability: DISCOVERY,
            handler: |_, _| {
                let operations = Self::OPERATIONS.map(|operation| operation.capability);
                Ok(json!({"protocol_version": PROTOCOL_VERSION, "operations": operations}))
            },
        },
        Operation {
            capability: harmony_status::CAPABILITY,
            handler: |_, _| Ok(json!(harmony_status::status())),
        },
        Operation {
            capability: harmony_websearch::PROVIDERS,
            handler: |router, _| Ok(json!({"providers": router.search.providers()})),
        },
        Operation {
            capability: harmony_websearch::QUERY,
            handler: |router, params| Ok(json!(router.search.query(params).map_err(Error::from)?)),
        },
    ];

    pub(crate) fn new(search: Search<P>) -> Self {
        Self { search }
    }

    pub(crate) fn dispatch(&mut self, request: Request) -> Response<Value> {
        let result = if request.version != PROTOCOL_VERSION {
            Err(Error::new(
                "unsupported_version",
                "Unsupported protocol version.",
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
