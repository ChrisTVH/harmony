# Evaluating read-only checks for secondary agents

**Decision:** start with built-in, data-only checks on sealed evidence.
Do not expose Terminal or a configurable command runner to a secondary.
Harmony now implements `json.syntax` over approved evidence. The
external-validator experiments below are evaluation only; no secondary
command runner is registered.

## What was verified

The probes used Bubblewrap 0.13.1 on Linux, synthetic inputs, and no live
model or credentials. No real project was mounted inside a probe.

| Probe | Observed result |
| --- | --- |
| Existing Pi Terminal isolation test | Passed with the real local backend. The fixture sees the selected copy, not subsequent host edits, other project files, the host home, credential variables, or the host loopback. Workspace writes fail; private temporary writes and process cleanup work. |
| Existing Pi secondary test | Passed with local simulated providers. Proposal and textual review use separate permissions and still have no tool that can run a process. |
| Canonical prepared Terminal call with a fixed line count | Counted the two original lines of a sealed file even after the host fixture was changed to one line. The host copy stayed unchanged by execution. Used Terminal only as a test harness, not as the secondary interface. |
| Fixed JSON syntax probe launched directly, without a shell | A fixed `jq` invocation with read-only system libraries and a sealed input accepted one valid JSON document. Malformed, empty, and multi-document input returned a nonzero status without result bytes on stdout. The probe did not mount the host checkout or home. |

The repeatable Pi checks are `Pi offline smoke: terminal isolation` and
`Pi delegates read-only snapshots` in the [offline suite](../guides/testing.md).
The count and JSON probes were one-off fixtures, not new production tools.

## Native `json.syntax` contract

The first built-in validates JSON syntax on one approved snapshot, using
the Rust parser without an executable dependency. The `jq` feasibility probe accepted
duplicate keys and large numeric literals; that says nothing about a
Rust parser's semantics. The implemented contract is:

| Input or condition | Required behavior |
| --- | --- |
| Exactly one UTF-8 JSON value with optional surrounding JSON whitespace | `valid`. Top-level scalars and arrays count. No schema or type judgment. |
| Duplicate keys or syntactically valid numbers outside a machine float range | Syntax-only validation does not interpret or coerce values. Do not reject duplicates or large numbers merely because a materialized representation would lose information. |
| Bad UTF-8, BOM, malformed syntax, empty input, trailing non-whitespace, or multiple values | `invalid`. Do not echo the input or the parser's raw error. |
| More than 4096 input bytes or more than 32 nested arrays/objects | `unavailable` with a fixed limit reason, not a syntax verdict. Check the byte limit first, then UTF-8/BOM, then depth before parsing grammar. An incomplete input beyond the depth limit can therefore be `unavailable`. A scalar is depth zero; the outermost container counts as one. |
| Unknown check, absent approval, another job's evidence, changed project, or cancellation | Reject before an effect or result. Do not produce a reusable check receipt. |

Cover the exact byte and depth boundaries, malformed and multiple values,
duplicate keys, large exponents, and an input marker that must not appear
in the response. In Pi, verify that a missing grant prevents execution,
approved evidence is addressed by its actual index and digest, and
revocation before delivery withholds the result. Proposal syntax and target-scope validation already
exist in the [proposal flow](../../user/guides/secondary.md#propose-and-review-without-writing);
do not duplicate them behind a second tool without a new use case.
A successful syntax check does not validate business rules, run tests, or
turn a textual review into proof that a patch applies.

Set `"json_check": true` on a selectable profile; single-agent mode
cannot opt in. During `start`, `json_check_snapshots` lists the one-based
indices in `files` that may be checked. Those indices are validation-only
by default. To allow reading their text as well, put the corresponding
indices in the separate `json_read_snapshots` subset. Pi distinguishes
the two modes in the consent dialog and shows the exact snapshot locally. In addition to ordinary read and delegation
permissions, grant `delegate.check` on a resource such as
`json.syntax:src/settings.json`, relative to the verified project root.
A check is available once per selected index in that job.

The secondary sees `check_snapshot_json` with only an index. It receives
the check ID, version, input index, input SHA-256, the candidate ID for a
textual review, and a closed syntax result. It does not receive the raw
snapshot in that result. The read tool refuses check-only indices
even if it is available for other evidence in the same job. The final
model turn is reserved for its answer and offers no tools. Rust's local `checks.json_syntax` accepts only `{ "text": ... }`
and cannot read any path or spawn a process. Pi, not that pure parser,
applies job-specific authority and rechecks the scope before delivery.
The result contains no excerpts, stdout, stderr, or parser messages.
If a future check needs to disclose raw output, obtain separate consent
for its exact bytes and destination first. A denial, cancelled job,
replaced candidate, or scope change cannot produce a reusable receipt.

## Deferred capabilities

The successful fixed-executable probe establishes feasibility for a
narrow fallback, not permission to run project code. If an external
validator becomes necessary, the broker must own the trusted executable,
its fixed arguments and inputs; the model must not supply command text,
paths, options, environment, or a script. Use a process without a shell,
only sealed input snapshots, private bounded temporary storage, no host
credentials or network, and bounded execution and output. The existing
Terminal route takes arbitrary shell strings and is not an appropriate
worker API. The fixture does not establish CPU, memory, or process quotas.

Defer whole-project builds, test suites, package-manager commands, and
checks that load repository scripts or plugins. A read-only mount alone
does not make project-controlled code trustworthy. No brokered Patch
application is implied; that remains a separate security boundary in
the [capability design](../design/secondary-effects.md).
