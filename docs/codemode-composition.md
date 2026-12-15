# Code Mode composition and worker reuse

**Status:** [fixed composition](codemode.md#approve-a-fixed-two-stage-composition)
and [temporary worker reuse](codemode.md#approve-two-tasks-for-the-same-temporary-secondary)
are opt-in Pi pilots. An interpreter-facing API remains a design only.

## Start with a reviewed two-stage plan

The existing pilot approves one read-only secondary assignment or one
text-only model call. Preserve its approval, snapshot, and delivery checks.
Add the smallest useful composition next: an approved analysis followed by
a text-only synthesis of the validated report. Keep both stages in the Pi
host; do not expose a general-purpose effect dispatcher to the interpreter.

1. Before the first request, verify the plan locally. The plan names at
   most two stages, their eligible profile IDs, exact literal tasks, exact
   snapshot paths, and any explicit dependency on an earlier result.
   Stage identifiers and dependencies are fixed before execution; no
   cycles, dynamic recipients, or result-driven creation of stages.
2. Show the operator each initial disclosure and the execution budget.
   An approval of the plan is not approval to send future, unseen output.
   After an upstream result arrives, validate it locally. If a later
   request would include it, separately show and obtain approval for the
   exact derived input and recipient before sending. This applies even
   when both stages use the same endpoint. No quiet fallback.
3. Give later stages only the explicitly approved fields, serialized as
   data. A result can neither authorize a tool nor change its destination,
   select a model, add a snapshot, or create more work. Return a bounded
   result once to the original primary, with a redacted journal receipt.

For the first implementation, select a small host-owned TypeBox schema by
name (for example, a summary and a bounded list of findings). Enforce byte,
field, and array limits locally after parsing JSON as unknown. Reject
missing or additional fields, invalid JSON, and out-of-budget values.
Provider response formatting is not validation. Do not accept user-defined
schemas, fetch schema references, or retry malformed replies in this pilot.

## Reuse the worker, not its authorization

One private host-owned worker handle is scoped to the same foreground run.
It has no interpreter-visible identifier, transport session ID, permission
token, or route. Its states are
`idle`, `running`, and `closed`. Allow one outstanding request; reject
concurrent requests rather than queuing them. Cancellation closes the
handle and discards late output. The host releases resources on normal
return, error, cancellation, or session shutdown.

Bind the handle to the original Pi journal and active branch, physical
workspace, primary policy revision, primary model route, secondary
definition and guidance, eligible route and credential identity, and
the original snapshot contents. Verify those bindings at admission,
before disclosing anything, before every request, and before returning a
result. A changed model, expired scope, or failed check closes the handle.
Do not recover or reopen handles after Pi exits.

A follow-up requires a fresh approval of its exact task, recipient and any
previous context it will receive. Reuse must not silently attach the full
previous transcript or widen the original snapshot set. If a permission
for data already disclosed to the worker is withdrawn, close the handle;
removing the data from the next request does not undo earlier disclosure.
A new route or wider scope requires a new independent assignment, not an
upgrade to this handle. The existing separately approved, saved secondary
sessions remain a different workflow.

## First verification budgets

Use these as ceilings for the prototype, not configuration defaults:
two sequential stages or two turns on one worker, one in-flight model
request, six provider requests total (including snapshot-tool rounds), and
at most four distinct text snapshots of 4 KiB each for composition.
The reusable worker accepts at most two, bounded further by the profile's
per-task call budget minus the final answer. Limit outgoing provider
request bodies to 48 KiB total, counting repeated context, and reject
results above 4 KiB per stage instead of truncating structured data. The
host spends a slot before sending; cancellation, rate limits and uncertain
outcomes do not refund it. Retain enough budget for a final
answer without tools or reject admission. No automatic retries or background
work. Approvals have no user-response timer; execution deadlines apply to
active provider work, not time spent reviewing a prompt.

Use only models resolved from the configured eligible secondary profiles.
Keep the pinned physical route and supported generation settings. A plan
or result cannot override the endpoint, credentials, model, or limits.
Stop further dispatch on rate, budget, identity, or policy failure;
withhold dependent results on revocation. Cancellation cannot recall data
already sent to its approved recipient.

## Gates before interpreter exposure

Use a real Pi session with a loopback model and synthetic snapshots:

| Case | Required observation |
| --- | --- |
| Two stages with valid output | Exact second-stage input is reviewed; only approved fields reach the selected route. |
| Malformed, excess or unexpected output | No dependent request or action; no retry. |
| Approval denied, model changed, branch forked or scope revoked | No new request; no delivery under the invalid scope. |
| Budget, concurrent ask or duplicate close | Counters never exceed their ceilings; cleanup is idempotent; no queued work starts on close. |
| Cancellation during a request or after a rate limit | No later dispatch, retry, or disclosure; an in-flight request is cancelled locally where possible. |
| Restart, reuse and history | An old handle is unusable; no protected snapshot, intermediate report or credential appears in the Pi journal. |

First prove checked composition in the host. Then prove the single
foreground reuse handle using the same tests. An interpreter-facing API,
model selection beyond the configured catalogue, durable workers, and
primary orchestration are separate decisions. See the [parity review](codemode-parity.md) for what the Pi tests establish;
they are not proof of complete OpenCode parity.

## Reference comparison

At OpenCode checkout `d98c6c183c`, `packages/core/src/codemode/agents.ts`
separates a durable `agent()` start/wait/cancel path, `agent.start()`
worker handles closed with the execution scope, and a tool-free `llm()`
call. Its host validates structured answers and stops new work after a
run-level usage limit. Harmony should adopt host-owned validation and
lifecycle cleanup first, without taking on retry, resumption or arbitrary
model routing.
