# Secondary agent sessions

A persistent direct secondary is a child session in Harmony, not a parser for a
bundle of snapshots and not a saved copy of the last assignment. The
primary chooses a specialist by ID and sends a plain-text prompt. A follow-up
addresses the child session ID; Harmony opens that child's own history.
Project files are requested through tools when needed. Snapshots remain
an optional, narrower mode for frozen evidence.

## Reference and scope

OpenCode 2.5.1
[dispatches a prompt in a child session](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/subagent.ts#L98-L187)
and [derives available tools from a common registry](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/context.ts#L166-L211).
Harmony adopts those behaviors, not OpenCode's operator or credential model.

- **Session:** bind each child to its parent session and branch, agent ID,
  project, approved provider route and authority. Never copy the parent
  transcript. Keep the child's model and thinking setting pinned at launch
  unless explicitly reconfigured in a new child session. Cancellation must
  stop further dispatch and block stale output from reaching a new recipient.
- **Tool catalogue:** start from the same tool definitions as the primary.
  Attach handlers that act as the child, never as the primary. Don't advertise
  tools without a child-safe handler and an available backend. Provider
  compatibility and the role's effective policy still limit availability.
- **Permissions:** share the project/global baseline, not the primary
  agent's Markdown overrides or its saved approvals. Apply the specialist's
  rules within the project, launcher and managed-policy ceilings. Recheck the
  concrete action and resource immediately before an effect and before
  disclosure. An explicit deny remains a deny; an ask goes to the operator.
- **Hard exclusions:** no Secret, personal Memory, inherited credentials or
  authority to approve plans. Apply these restrictions at dispatch, including
  indirect execution through Code Mode and MCP. Don't promote plugin or shell
  access that bypasses the child's authority.
- **Pyramid:** capability reuse does not change who can delegate or approve.
  Route assignments and questions through the authenticated parent; keep
  nested delegation within the existing depth and role restrictions.
- **Evidence:** reports, file contents and prior assistant messages remain
  untrusted evidence. Only the approved task and trusted guidance act as
  instructions, and neither can grant permissions.

## First-class child session contract

- Store a durable child ID, a verified parent session and originating branch,
  a project identity, an agent ID, and the child's pinned generation settings.
  Opening the parent must not automatically dispatch work to its children.
- Maintain the child's own sequence of turns. The parent appends a prompt
  by child ID and receives a bounded report; it does not supply transcript
  text or ingest the child's full history. Persist only history allowed by
  the child's retention and data-delivery policy, not credentials, private
  operator inputs, scratch, or raw tool buffers.
- Manage child sessions through Harmony's session lifecycle: list and reopen
  under the owning parent, cancel in-flight work, and account for descendants
  in archive, restore, and deletion. No foreign parent, project, or branch
  may reopen a child. A provider or permission change cannot silently grant
  broader access to the child's old history.
- Prove restart and multi-turn continuation in Pi: reopen the same child
  after several exchanges, verify its earlier authorized turns are restored,
  and prove that a second parent cannot use the ID or receive its report.
  The current round checkpoint and latest exchange do not satisfy this test.

## First implementation compared with OpenCode

OpenCode stores `parentID` on the child and validates it before reusing the
child's session ID. It prompts that child directly, without replaying the
parent transcript. It can explicitly switch the child agent or model.
Harmony adopts the identity and prompt behavior, but pins the same worker
and thinking level for the child. To change that worker, create a new child.
The current parent model is only the approved recipient of the current reply;
changing it cannot change the worker or receive an in-flight reply.

[OpenCode's TUI](https://opencode.ai/docs/cli/keybinds/) offers a subagent
picker and sibling/parent navigation. Harmony follows that structure
inside the owning primary's operator command, but renders the selected
child as read-only: switching Pi's active session would otherwise bypass
the dedicated worker and its scoped tool handlers. The picker uses
authenticated parent checkpoints for its inventory and opens only the
selected child's verified text history. It never browses child files by
arbitrary user/model-supplied paths and never sends session text to a model.

Harmony stores each turn as native Pi entries in its own private segment,
rather than copying all earlier turns into every revision. Reopening
reconstructs the linear journal and validates its digest against the
parent's acknowledgment. The child's origin is sealed at the first
admission and checked on all later rounds; a more recent checkpoint cannot
make a fork eligible. On restart, the next approved round restores the child's
recent complete exchanges (up to 24 KiB of serialized messages), while
preserving earlier approved text in the journal. No primary transcript, raw tools, scratch data or credentials are
copied. Reopening never redispatches an interrupted round. Automatic
retention preserves a linked parent rather than moving or deleting it
alone; manual archive, restore, and purge operate on verified families.

## Family retention

In OpenCode 2.5.1, [archive and unarchive](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/session.ts#L84-L93)
change the selected session's archived state. [Removal](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session.ts#L425-L438)
interrupts execution and recursively removes children. Harmony instead
provides three manual operator operations on a settled family and can
archive verified inactive families during cleanup. Archive validates
all branches of the saved parent, the exact child checkpoints and journals,
and a private gzip bundle before removing originals. Restore verifies
the bundle in memory and creates child files before publishing the parent.
Only restore can finalize interrupted archive removal when the live parent
and every child still match the bundle exactly. Purge applies only to an archived family and retains the archive if a
conflicting surviving member cannot be verified. Operations use the existing
exclusive session writer guard and revalidate the reviewed input.

The pilot refuses mixed native Pi forks, legacy secondary checkpoints and
incomplete child admissions. At Pi startup or during manual cleanup, the
ordinary retention scan can nominate linked parents. Only one verified
family from the current workspace is archived per pass, with the existing
age and confirmation preferences. Every family member must meet the idle
cutoff. A shared quota of 128 archives stops new family archives without
evicting existing ones. Permanent family deletion is manual.

Unlike OpenCode's recursive removal by recorded parent ID, orphan handling
has no delete step: the operator gives an exact child ID. Harmony validates
the native journal and canonical parent path, checks that the parent and
child have no live or archived custody in the standard session store, and
checks live transcripts for references with a bounded scan. Both review and
publication use the existing writer guard. The original old journal is
moved atomically into private quarantine without replacing an existing
destination or modifying checkpoints.

## Interrupted native rounds

[OpenCode 2.5.1](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/execution.ts#L146-L184)
retains an execution claim on server shutdown and can continue the
interrupted work after restart. Its report delivery happens after
settlement. Harmony also separates durable settlement from delivery, but
never continues work automatically. The original primary can approve a
different prompt on the same child ID with `recover_interrupted: true`.
The last acknowledged projection is the only history eligible for model
context. The initial admission seals its scope and originating branch;
older first-turn markers without that seal cannot recover in place.

The writer gate protects backup publication, releasing the old claim,
and claiming the replacement. The backup is checksummed and synced, and
its identity is rechecked before removing each original. A damaged backup
does not release the interrupted claim. The interrupted bytes stay in a private sidecar,
never become an acknowledged round, and are not added to the family
archive. A native checkpoint is published before the parent authenticates
it; an interruption before that acknowledgment cannot expose its result.
An acknowledged report remains readable, not automatically delivered.
This is not an exactly-once guarantee for external effects.

## Implementation slices

1. **Implemented:** A direct prompt from a saved primary creates a child
   by default, with native Pi journal, pinned worker, and parent-owned
   authorization. A new prompt with the same child ID continues its history.
   Legacy snapshot checkpoints remain separate; no automatic migration.
2. **Implemented:** `harmony_read` offers exact, reviewed text reads to
   ephemeral jobs. `harmony_check_patch_syntax` shares the primary's syntax
   contract without previewing or applying patches.
3. **Implemented:** `harmony_ls` offers exact, nonrecursive directory
   listings to opted-in ephemeral jobs. Both Read and Discover must allow
   the directory, its ancestors and each included entry. Recheck authority
   before delivering each page. Saved approvals do not count.
4. **Implemented:** Find and Grep are separate from listing, with explicit
   `search_directories` for ephemeral direct jobs. Compare OpenCode 2.5.1
   [Glob](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/glob.ts#L64-L94)
   and [Grep](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/grep.ts#L101-L131):
   those tools perform an invocation-level permission check on the pattern
   and use ripgrep under the requested root. Harmony also intersects Read
   and Discover at traversal and ignore-file access, confines the search
   to exact approved roots, and rechecks paths, ignore rules and grep
   revisions before delivery. Ignore files must remain stable while read;
   unreadable nested ignore rules fail closed.
5. **Implemented:** Share catalogue declarations for Read, List, Find,
   Grep, Check Patch Syntax and Scratch while retaining separate secondary
   handlers. The trusted launcher can select a named `secondary_baseline`
   for worker actions. Global rules and managed limits apply; the parent
   still authorizes delegation itself. Older launch configurations retain
   the existing primary ceiling. The Read backend rechecks the secondary
   scope when opening approved files, including existing Code Mode
   snapshots. Child-primary and nested pyramidal Knowledge routes remain
   bound to their original parent ceiling.
6. **Implemented:** Saved native children can use the reviewed live Read
   handler, and can read assigned Project Knowledge when the launcher opts
   in with `saved_knowledge`. Each of at most five assigned Knowledge
   records is pinned to its latest revision; there is no write or approval
   route, and a saved child cannot select a separate approved plan document. The operator's
   live Read review pauses the worker execution budget, not cancellation.
   Compare [OpenCode 2.5.1 Read](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/read.ts#L126-L147):
   both authorize before opening a path, but Harmony also requires a
   separate review of the exact bytes and recipient even after Read allow.
   Harmony keeps previous exchanges local for both opted-in capabilities,
   since assistant prose may quote old data; the child ID, worker pin, and
   private journal are unchanged. Revoking the bound profile or definition
   invalidates the existing child for model continuation.
7. **Implemented:** Direct implementers opt in to `patch_targets` and/or
   `terminal_commands`. OpenCode 2.5.1 checks the resolved destinations of
   [Patch](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/patch.ts#L196-L212)
   under `edit`, and checks the agent and session policies before
   [Shell](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts#L397-L411)
   spawns. Harmony shares the catalogue entries but retains separate
   restricted handlers. Patch authorizes a single exact existing file in
   the project root, shows the exact diff locally, and binds Apply to
   its preimage. The worker only receives a fresh handle; the backend
   approval digest never leaves the host. Terminal permits a single reviewed exact command in
   Bubblewrap with an empty workspace snapshot and no input or reusable
   handle. Parent backend policy and secondary scope both apply, without
   standing approvals. Report delivery rechecks scope. No effects are
   replayed, and previous exchanges for these profiles stay local.
8. **Implemented:** Direct secondaries may request opt-in `skill_ids`.
   [OpenCode 2.5.1 Skill](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/skill.ts#L45-L64)
   resolves the skill ID, checks permission in the current invocation,
   then prepares the instructions and available files. Harmony also
   authorizes by exact ID, but limits this path to operator-owned
   `SKILL.md` text. It neither enumerates assets nor executes scripts.
   Each read requires separate exact-text approval. A digest and live
   policy checks prevent stale context or report delivery, and prior
   exchanges stay local for opt-in saved profiles.
9. **Implemented:** Direct Web jobs explicitly opt into exact `web_urls`
   or `web_queries`. OpenCode 2.5.1 authorizes
   [Web Fetch](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/webfetch.ts#L75-L105)
   again before each redirect and checks the query before
   [Web Search](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/websearch.ts#L54-L72).
   Harmony runs every secondary request through explicit one-time review
   and the existing backend. This narrow path does not follow redirects,
   and Search passes only reviewed direct provider IDs, never Codex.
   It withholds evidence if policy or provider scope changes and does not
   project earlier Web exchanges when a saved child resumes.
10. **Implemented:** Opted-in direct children can run one reviewed,
    bounded foreground Code Mode script. [OpenCode 2.5.1 registers each
    nested call under the execute call's permission scope](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/codemode/tool.ts#L735-L755).
    Harmony also rechecks nested authority, but its secondary broker
    projects only the approved live Read and MCP text inputs from the
    same assignment. It never calls the parent tool registry. Nested file reads revalidate
    policy and match identity and bytes to their receipt. Nested MCP
    reads revalidate the exact resource policy and use only the frozen
    text copy previously shared; they do not import the MCP transport. Admission is checked again after waiting for a sandbox
    worker slot. Revocation aborts the sandbox even if the script
    catches the nested error. There are no nested effects or durable runs.
11. **Implemented as a pilot:** Read exactly assigned local MCP text resources
    from direct children. [OpenCode 2.5.1 authorizes a resource by server
    and URI](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/mcp-resource.ts#L56-L86).
    [It separately authorizes MCP tool calls by namespaced
    tool](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/mcp.ts#L88-L119).
    Harmony follows the exact resource boundary, not the native tool
    registry. The launcher pins the server label, IPv4 loopback port and
    URI. The child can neither change the destination nor select a
    protocol operation. Pi reviews the request before contacting the
    server and the exact bounded text before sharing it. The JSON-only
    client does not reuse primary MCP servers, credentials, sessions,
    approvals, instructions or output metadata. Access is rechecked
    before each request and before worker and primary delivery.
12. **Implemented:** Direct secondary Code Mode can reuse the exact MCP
    snapshot only after the same assignment has completed both resource
    reviews. Unlike OpenCode's live nested execution, the broker cannot
    open another MCP resource or request new authority. The file and MCP
    inputs share the two-attempt budget. The in-memory snapshot is discarded when the job ends or is retired;
    the report delivery guard retains only the resource key for its
    authorization check. The snapshot is never persisted as a tool
    receipt or reprojected on resume.
13. **Implemented:** Report-only child primaries can opt into one grammar
    check through the shared Patch Syntax contract and Rust parser. They
    must satisfy the ancestor and child policy; this does not grant
    Patch, project access, or tools to a pyramidal leaf. See
    [Primary orchestration](primary-orchestration.md).
14. **Implemented:** A configured pyramidal leaf can opt into the same
    one-check Patch Syntax flow. All three policies must allow it; the
    leaf can add a denial. The outgoing task and returning report still
    require separate reviews. No parent history or project files reach
    the leaf, and its grammar receipt stays in its own exchange.
15. **Implemented:** A direct profile can opt into one independently
    reviewed first-page check of an assigned local MCP server. [OpenCode
    2.5.1 lists resources and templates for a permitted server or all
    permitted servers](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/mcp-resource.ts#L19-L54).
    Harmony requires an exact server and the applicable Read policy.
    It projects only exact assigned text URIs in the returned page,
    not server-supplied titles, descriptions, cursors, or other URI
    matches. Malformed or inconsistent entries for an assigned URI are
    withheld. Listing does not consume or replace the separate reviewed
    Read. Live listing is not projected to Code Mode or pyramidal workers.
16. **Implemented:** Secondary Code Mode can also process the bounded
    text already shared by a separately reviewed Fetch or Search. The
    broker uses exact URL or query keys and shares the same two-attempt
    budget with file and MCP reads. [OpenCode 2.5.1 can invoke live nested
    tools within their permission scope](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/codemode/tool.ts#L735-L755);
    Harmony does not expose Fetch, Search, or a runtime network client
    to this script. Current policy and search-provider availability are
    checked again. Copies are discarded on completion or retirement;
    only the existing authority receipts are needed to deliver a report.
17. **Implemented:** Direct secondary Code Mode can consume the already
    shared first-page MCP listing as JSON text by exact server ID.
    [OpenCode 2.5.1 exposes live listing in Code Mode](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/mcp-resource.ts#L19-L54);
    Harmony reuses only the filtered receipt, never the live server.
    Listing and assigned Read authority remain required; the copy shares
    the two-attempt budget and is discarded when the single script exits
    or the assignment ends. The script cannot read resource bodies unless
    they were separately approved and already shared.
18. **Implemented:** Questions share the tool catalogue and the
    `question`/`operator` permission key. The worker still sees only
    `ask_operator`: one private free-text question on eligible
    unsaved assignments, with no saved approval, replay, or permission
    grant. [OpenCode 2.5.1 uses a session-bound questionnaire and excludes
    it from Code Mode](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/question.ts#L49-L86).
    Harmony likewise keeps questions out of Code Mode and pyramidal routes,
    and keeps the parent's richer form separate.
19. **Implemented:** The catalogue groups the primary's project
    Knowledge tools and the two distinct secondary record tools, without
    aliasing the primary operations. [OpenCode 2.5.1's Todo updates a whole
    session checklist and is excluded from Code Mode](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/todo.ts#L49-L72).
    Harmony's project records keep exact assignments and revision checks:
    saved direct children stay read-only, unsaved writers cannot govern
    plans, and Code Mode has neither record tool. The existing pyramidal
    Knowledge route retains its own exact two-tool ceiling. The provider
    refuses a write-only catalogue before model dispatch; the owning route
    still checks that required records were read. The primary session
    checklist keeps its separate permission.
20. **Pending:** Add remaining scoped handlers in the order below. An
    inventory entry describes a gap, not a permission grant.

## Remaining catalogue parity

This comparison uses OpenCode v2.5.1. Inventory only: existing Harmony
handlers, policies and tool projections are unchanged. The catalogue
already covers text Read, discovery, Patch, scoped terminal execution,
Scratch, Skills, Questions, Web, project Knowledge, MCP resources and
foreground secondary Code Mode, within each route's limits.

| Area | Current Harmony boundary | Disposition |
| --- | --- | --- |
| Visual Read (`harmony_view`) | Primary only; the secondary transport is text-only. OpenCode [turns media reads into model attachments](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/read.ts#L376-L397). | First candidate: one exact assigned project image for a direct secondary. The pilot requirements below do not apply to PDFs, Office media or indirect routes. |
| Backend status (`harmony_status`) | Existing primary tool checks the backend; it is not a secondary model tool. | Keep primary-only unless a real delegated use case needs it. Do not mix it with terminal status. |
| Terminal status and input (`harmony_terminal_status`, `harmony_write_stdin`) | The secondary can request one exact isolated command, not manage interactive or background jobs. OpenCode [exposes shell as a permissioned host tool](https://opencode.ai/docs/tools/#shell). | Defer until job ownership, isolation and cancellation can be verified. Never expose the primary's jobs. |
| Code Mode continuation (`harmony_code_job`) | Secondary Code Mode is foreground-only. Its already shared inputs do not confer live access. | Keep background/continuations and additional indirect calls out of this inventory's implementation scope. |
| MCP | The direct secondary can list assigned first-page text URIs and read individually approved text. OpenCode [also lists resource templates and can return media](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/mcp-resource.ts#L19-L94). | General tool calls, templates, media and remote servers are separate from resource reads. Do not enable them merely because a server is listed. |
| Orchestration and external access (`harmony_delegate`, `harmony_primary_child`, reviewed external Read/Patch/Terminal) | Direct secondaries cannot subdelegate or use the primary's external approvals. OpenCode [supports nested subagents subject to its depth and agent checks](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/subagent.ts#L80-L112). | Preserve the current route boundaries. New effects need their own design, cancellation and delivery checks. |
| Personal Memory, Secret and Knowledge governance | Kept outside the secondary catalogue. | Intentional boundary, not a missing parity item. |

### Deferred catalogue review

No current secondary workflow requires broader access to these tools.
A primary can run a backend readiness check before delegating; a generic
backend status query would not help a specialist finish an assignment.
Keep the following boundaries and revisit each independently:

- **Backend status:** reconsider only if a secondary needs its own
  capability check to choose between assigned operations. Return only
  assignment-scoped readiness, not general host information.
- **Terminal job control:** reconsider for a concrete reviewed command that
  cannot finish within the existing foreground budget. The job must belong
  to the same assignment, with separate observation and cancellation
  permissions and no primary job access. [OpenCode 2.5.1 includes
  background shell commands in its ordinary shell tool but omits the
  background option in Code Mode](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts#L56-L81).
- **Background Code Mode:** reconsider for a calculation that needs to
  survive a turn boundary. Its continuation would need to recheck the
  same assignment, approved inputs and cancellation before resuming or
  delivering a result, without replaying effects or inheriting authority.

This decision does not add tools or change the intentional exclusions for
Memory, Secret, or Knowledge governance. General MCP calls and broader
indirect routes remain separate work.

### First candidate: direct visual Read

The first backend slice prepares one bounded static PNG for local review.
It is disabled by default and not exposed to any model. Its exact project
path must pass both delegated Read and View with ordinary Allow; it does
not use standing approvals. The raster worker strips metadata and returns
a preview (at most 32 KiB) plus the source revision and digests. It does not
return the original or infer support for image delivery.

Pi's local review component accepts only a validated, digest-bound PNG.
It has no RPC or text fallback: the terminal must support Kitty graphics,
and the preview and recipient must fit before approval is possible. It
deletes the terminal image on exit and rechecks authority and the exact
preview after approval. This is a host-only component, not yet wired into
a secondary tool. The local destination check requires exactly one matching
Chat Completions model in Pi's registry with image input explicitly declared.
It binds the dedicated endpoint, model and credential, and invalidates the
review if the route changes or the capability is withdrawn. The label
never includes credentials. Approval yields a host-only permit that holds
one preview in memory. Redeeming it reserves the sole use before awaiting
checks, compares the source and preview again, and fails closed on
cancellation, revocation or any mismatch. Discarding the permit also
cancels in-flight revalidation. The caller must discard unused permits
when the assignment ends. This check performs no provider probe or upload;
sending a one-shot attachment in production remains pending. A synthetic
1×1 PNG fixture verifies one Chat Completions packet to an IPv4 loopback
server without credentials, tools, or forwarding. The fixture is not a
model-facing route and does not establish live provider compatibility.
OpenCode's media attachment projection does not replace this operator review.

The launcher profile can now name one exact relative `visual_path` ending
in `.png`, independently of the text snapshot list. The local preview
adapter requires the backend flag, pins the executable and verified
workspace, and rechecks Read and View on the assigned path and its ancestors
without saved grants before and after preparation. It revalidates the
workspace, live assignment and recipient after the policy checks rather than
starting a local preview read on a stale decision. The image does not become a text snapshot,
and configuring the path does not expose a tool or enable any upload.
The host-only review entry point combines those checks with the live direct
assignment and a single pinned recipient. An assignment replacement can
invalidate the permit even if it keeps the same path. Unlike OpenCode
v2.5.1's [media result](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/read.ts#L383-L397),
this entry point returns only a local approval permit, not a model attachment.

The offline integration fixture uses the native backend, ImageMagick and
Bubblewrap on Linux to review a synthetic PNG in a disposable project. It
also checks source replacement and View revocation after approval. It uses
local model metadata and a simulated operator UI, not a network request or
a live Pi session. It runs automatically with the strict Pi suite and uses
the same backend binary. To run it on its own, from the repository root:

```sh
cargo build -p harmony --locked --offline
export HARMONY_TEST_VISUAL_BACKEND="$PWD/target/debug/harmony"
(cd pi-package && bun test ./tests/unit/secondary/visual-review.ts --test-name-pattern 'uses the native backend')
```

Start with one explicitly assigned, static project image. The secondary's
existing endpoint and model identifiers do not establish image support.
Only offer the tool when the configured endpoint/model pair is explicitly
known to accept the chosen image format; do not infer capability from a
model name or from the primary's selection.

Use a bounded rendered preview with no fallback to the original file.
The operator reviews the exact preview and the receiving secondary. Before
sending, recheck the exact path, source revision, Read and View permissions,
and the same approved endpoint/model pair. Withhold the preview after
revocation, cancellation or recipient change. Do not put image bytes in
the journal or replay them when resuming the child; check current authority
again before delivering an image-derived report.

Before catalogue exposure, verify the allowed image, denied and changed
sources, unsupported endpoints/models, changed recipient, cancellation,
revocation and no replay. Re-run the isolation matrix before any additional
indirect effect or general MCP tool.

## Route-specific safety checks

[OpenCode applies configured rules per agent](https://opencode.ai/docs/permissions/#agents)
and supports [remembering approvals in the session](https://opencode.ai/docs/permissions/#approvals).
Harmony additionally checks a hard tool ceiling at the provider boundary,
before an indirect request is sent. It checks both the requested feature
and the exact projected tool names. The ceiling does not grant any tool;
the caller still needs the exact approved assignment and current policy.
Cancellation is rechecked after request admission, after reading the
bounded response body, and before interpreting any reply. An aborted
response cannot become an indirect tool call or a report.

| Indirect route | Maximum model-facing tool set |
| --- | --- |
| Code Mode model-only call | None. |
| Code Mode delegated agent | Read already assigned snapshots. |
| Pyramidal report-only agent | Optional bounded Patch Syntax. |
| Pyramidal Knowledge agent | Assigned project Knowledge read/write only; no plan approval. |

The regression matrix checks every configured gate against each of the
four indirect routes. It verifies rejection before dispatch for undeclared
gates and pre-cancelled requests, exact advertised names without
duplicates, and rejection of ordinary tool calls that a model returns
without having been offered them. A new gate requires an explicit test classification. OpenCode
[v2.5.1 checks the parent, nesting depth, agent mode, and target agent
permission](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/subagent.ts#L80-L112)
when starting a child. Harmony's route-specific transport ceiling is an
additional boundary, not a replacement for agent policy. Re-run the matrix
for any future expansion; this does not approve new capabilities.

The direct worker continues to get only its separately scoped handlers.
Rust denies root-only Secret actions, generic MCP calls, and Knowledge
approval/cleanup on both delegated policy surfaces even with wildcard
Allow. Remembered primary approvals cannot resolve a delegated Ask.
Worker transport uses only its dedicated credential when explicitly
configured; it does not copy the root credential or put the worker
credential in the model transcript. Personal Memory remains outside
these tool projections.

This is not full catalogue parity. Existing snapshot, Knowledge and
pyramidal routes keep their restrictions outside explicitly enabled handlers. A child persists full approved text turns within the 32-round
journal limit. Profiles without scoped data or effects restore a bounded
recent window to the model.
Automatic family purge and background execution remain out of scope.
[OpenCode](https://opencode.ai/docs/permissions/#agents) appends an agent's
own permission rules after the global rules. Harmony's separated mode
keeps the workspace baseline as a ceiling that specialist permissions
cannot widen.
