# Request lifecycle: Read

This walkthrough follows a regular workspace text read. Scratch, visual
reads, and delegated reads have their own delivery rules.

~~~text
Agent asks for a file
    → The Pi adapter validates the request
    → Rust checks the workspace and permission
    → Operator review if required
    → Rust returns a bounded page
    → Pi checks protected model delivery
    → TUI renders the result or its receipt
~~~

1. **Receive.** [The Read adapter](../../../pi-harmony/extensions/tools/read.ts)
   registers the tool when the extension loads. At call time, a valid
   workspace request becomes
   `read.file` [over the JSONL client](../../../pi-harmony/src/transport/session.ts).
2. **Route.** The [CLI's framing loop](../../../crates/cli/src/protocol/tools.rs)
   parses the request. The [operation registry](../../../crates/cli/src/tools/registry.rs)
   ties capability discovery to dispatch. The backend enforces
   [permission rules](../../../crates/core/src/permissions) and
   [file access and result bounds](../../../crates/tools/read/src).
3. **Review if needed.** When the backend requires approval, the
   [host flow](../../../pi-harmony/src/read/approval.ts) prepares the exact
   read, checks the returned scope against the request, and uses the
   connection's pending review to complete that read. A denial is not a
   reason to retry through another tool.
4. **Deliver.** [The delivery layer](../../../pi-harmony/src/read/delivery.ts)
   keeps reviewed source content separate from reusable history. It checks
   that authority, recipient, and conversation still match before supplying
   the content. Reviewed delivery also asks the backend to recheck authority. The interface may show a receipt rather than retaining the
   reviewed bytes.

Change paging or file decoding in the Read crate. Change the approval
sequence or recipient checks in the owning Pi feature. Change only the
display when the behavior and result are already correct.
See [Testing](../guides/testing.md).
