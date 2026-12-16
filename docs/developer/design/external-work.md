# Work outside the active workspace

The completed pilot is opt-in and limited to the interactive primary.
`HARMONY_EXTERNAL_DIRECTORY_PILOT=1` enables session-only directory consent
for the existing [external reader and pilot operations](../../user/reference/permissions.md#skills-and-external-directories).
External Patch and isolated Terminal have separate launcher opt-ins. None
widens existing read approvals or changes the active workspace.

## Decision: authorize the directory, then the operation

Follow [OpenCode's directory and operation model](https://opencode.ai/docs/permissions/#directories).
An external path stays external. Naming or approving its directory does not
add a writable workspace root, change the active project, or grant every
tool access. Do not require staging or a separate workspace to perform an
authorized edit in a trusted external directory.

1. The operator selects a canonical directory explicitly. Start with the
   existing launcher-selected scope; the model can request access but
   cannot register or widen the scope. The backend resolves paths under
   that directory and rejects unmanaged roots, sensitive paths, links,
   mount crossings, and a replaced directory.
2. Evaluate `external_directory` on the canonical scope and the separate
   operation rule on the concrete resource. Read and edit use canonical
   paths; execute uses the exact invocation and its working directory.
   A denial at either layer blocks the entire operation before an effect.
   Ordinary workspace tools and their roots retain their existing behavior.
3. If either layer requires review, present one dialog with two distinct
   decisions: the exact effect being authorized now and the optional
   directory permission that may be reused in the active session. A
   remembered directory permission satisfies only the directory check.
   It cannot settle a future operation review, override deny, or enable a
   different execution mode.
4. Recheck directory identity, current policy, operation inputs, session and
   recipient at the effect boundary. Root replacement, changed preimages or
   a changed request invalidate the review. Managed denials and mandatory
   reviews still apply in permissive mode.

Unlike OpenCode's default policy, Harmony retains explicit opt-in and
default deny for external access. Reuse must not silently broaden the
reviewed directory to its parent or repository root. Directory and
operation decisions are distinct in Storage and in the review screen.

## One review, two scopes

The dialog states **Apply now** (or **Read now** / **Run now**) and, separately,
**Remember this directory for this session**. The first section shows the
exact file and diff, or command, working directory, isolation and output
recipient. The second shows the canonical directory that would be remembered;
it is optional and off by default. Cancel grants neither decision. A denied
operation must not show a consent path that can override the denial. If
loading the preimage requires permission, respect Read policy and do not
expose protected contents in a preview or model result. A combined review
is a UI convenience, not a reason to read before eligible.

Keep the reusable directory decision in runtime memory only. Bind it to the
live Pi session, verified project, operator policy and profile, physical
model destination, and identity of the exact reviewed directory. It may
cover eligible targets under that directory only, never its parent,
repository root, sibling, alias, or newly mounted subtree. A different
session, reopened Pi instance, changed model or scope, directory replacement,
or revocation requires a new review. Nothing in the session transcript,
preferences or SQLite can restore this decision. Forget it with
`/harmony permissions revoke-directory`. Existing exact-file approvals
keep their original behavior and never seed a directory grant. A managed
no-save or fresh-review requirement on the directory disables remembrance.
For edit and execution, durable policy is a separate operator
configuration action; there is no **Always** button that writes a new
grant to disk.

If a later patch targets the same directory, skip only the directory prompt.
Show the new diff when the operation requires review, and recheck the
preimage directly before applying the exact patch. Remembering a directory
does not authorize a command, network access, or even the next edit.

## Read, edit, and execute

| Operation | Pilot behavior |
| --- | --- |
| Read | Preserve the current exact-file text reader and its review/recipient guarantees. Existing saved approvals are not migrated into operation-neutral directory grants. |
| Edit | Apply the exact reviewed update **to one original, existing text file** in an explicitly trusted external directory. Preview requires already-allowed preimage reads and separate Patch eligibility. The apply ticket and preimage are rechecked; no creates, moves, deletes, multi-file edits or formatter. |
| Execute | Authorize the external directory and exact invocation separately. Bubblewrap starts one foreground `/bin/sh` command in an empty `/workspace`, with up to four sealed UTF-8 text copies (8 KiB total), a four-second command deadline and no network, TTY, stdin, live mount or write-back. Output is still controlled by `terminal.observe`. |

Patch owns preimage checking, descriptor-relative access, commit receipts and
safe cancellation. An unsupported filesystem or ambiguous target is
refused. The trusted editing profile is not confinement against an external
process moving directories concurrently. Require a controlled directory
for that profile, and keep direct writes disabled when the operator needs
a stronger filesystem boundary. Do not treat a path rule as that boundary.

Shell command inspection, if added for a trusted profile, is a policy aid,
not a sandbox. A shell running directly as the host user has that user's
OS permissions beyond its working directory. Disclose this separately and
do not activate trusted execution from an isolated review, a saved directory
rule, or a failure to analyze a command. A first trusted pilot, if pursued,
should use explicitly allowed local development invocations and reject
operations whose scope cannot be established. No network, credential or
privilege approval is inferred from an external directory decision.

## Workspace-independent scratch space

Two independent slices are available. Isolated Terminal provides a
per-command `/tmp/harmony/` (`TMPDIR`) in its existing 32 MiB private tmpfs.
In the primary Pi session, `harmony_scratch` maps virtual text paths to
unlinked files on the filesystem under the private host `/tmp/harmony/`.
The backend measures available space there, without a product-level
aggregate byte cap. The tool limits each text file to 16 KiB and the
area to 32 open files, to bound tool input and open handles. Bytes are
only written after unlinking, so closing the handles or process exit
releases capacity. The area clears on branch or model change, extension
reload and shutdown. Isolated Terminal can receive up to four explicitly
selected text files (8 KiB combined) as sealed read-only copies with the
normal command review. A foreground command may also save its complete
successful stdout as a new Pi scratch text file, when that destination
is part of the review. This does not mount the host scratch area, return
arbitrary sandbox files, write back into the project, or grant access to
delegated agents. The tool redacts its results from reusable
history; input arguments can still appear in Pi history and must not
contain secrets.

Give every agent a writable scratch space at `/tmp/harmony/`. Writes to
its own scratch area do not require confirmation in either strict or
permissive mode, even without a project workspace. This is a built-in
temporary write scope, not an `external_directory` grant or a permission
to start a command. It grants no access to the rest of the host's `/tmp`
or to another session's scratch files.

Use real, private per-session and per-agent directories backed by the
filesystem that contains the configured host scratch root (default
`/tmp/harmony/`). The same visible path inside a confined process maps
only to the current agent's area. The backing filesystem may be disk,
a Btrfs subvolume, or tmpfs; Harmony does not mount or reformat `/tmp`.
The two storage areas remain separate even when passing a selected copy;
the Terminal tmpfs is not a measure of host filesystem capacity.
File tools resolve it against the private scope; an isolated process sees
only the area assigned to its owner. Do not bind the shared host parent,
reuse an arbitrary pre-existing directory, or follow links or mounts out
of that area. If the private boundary cannot be established, fail closed
rather than widening write access. Sharing or keeping a result outside
scratch is a separate action under the destination's policy.

### Capacity is a property of the backing filesystem

Inspect the actual backing store after verifying and opening the scratch
directory, not the pathname string or the host's root filesystem. Obtain
available bytes for the current user from filesystem statistics and
report a known applicable quota separately if available. A Btrfs subvolume
does not imply a dedicated capacity allocation; when a filesystem is shared,
the reported free space can be consumed by other writers. Filesystem
statistics are advisory, not a guarantee that a particular write will fit.

Warn without blocking when the available space is low: **Temporary storage
is almost full. Remove files you no longer need.** Use a rate-limited
warning based on the backing store, not a fixed product quota for all
scratch work. A full filesystem or quota produces a specific failure;
never evict active files or silently switch storage. If a separate
sandbox tmpfs still applies, show its limit as such, not as the size of
the host's `/tmp`. The tool's text and open-file bounds are per-operation and resource
limits, not a substitute for checking available filesystem bytes.

For isolated tests, use a disposable subdirectory per run. Delete that
run's intermediates automatically once its processes have stopped, on
success, failure, timeout or cancellation. Keep only outputs explicitly
retained for follow-up or debugging in the agent's scratch area, subject
to the available backing space and session lifetime. Agents remove their own files
once they no longer need them; managed cleanup uses ownership and run
lifecycle, not guessed usefulness or age, and does not remove inputs or
outputs still marked in use. Saving an artifact past session teardown
requires a separately authorized destination.

## Responsibilities and rollout

- **Storage:** keep operator configuration separate from session consent.
  Any configured eligibility is not an approval. The new directory decision
  lives in the active session, can be revoked independently, and is never
  serialized as a reusable grant.
- **Core and Rust tools:** evaluate both layers; keep resolved paths,
  execution mode and immutable patch metadata scoped to the current
  connection. Backend checks must apply even if the Pi UI is unavailable.
- **Pi:** present a single review per exact effect, distinguish pending,
  cancelled and unknown outcomes, and withhold unapproved output. Start
  with the interactive primary only. Do not inherit authority into Code
  Mode, delegated agents, automations or reusable history.

Implemented in order: the directory gate without changes to saved Read
grants, direct single-file Patch, and isolated Terminal copies. Trusted
external execution remains out of scope. The backend binds the effect and
review to one connection; unrelated calls, malformed requests and rejection
discard its pending ticket. Neither a valid ticket nor the directory
metadata authorizes an operation on its own: a direct protocol client must
obtain operator consent before submitting the effect.

## Acceptance

- A remembered directory does not authorize denied Read, Edit, or Execute.
  A pre-existing read approval authorizes only the reviewed file read.
  Revocation and root replacement invalidate reuse in both modes.
  Closing and reopening Pi, including resuming the same transcript, does
  not restore approval. Cancelling a combined review records neither
  decision.
- A confirmed text edit changes only its selected original in a disposable
  directory. Changed content or target, cancellation before commit, and
  replays produce no extra edits. Verify outcomes after interrupted writes;
  never auto-retry an uncertain result.
- External execution checks the directory and invocation independently.
  An isolated check cannot change the source, cannot see unselected files,
  and never falls back to execution on the host. Out-of-scope terminal
  behavior is not tested against a real project.
- Scratch writes need no approval in either mode. Test available-space
  warnings against the actual scratch filesystem, not a fixed cap. A
  full filesystem or applicable quota fails without deleting files or
  writing elsewhere. Two agents using
  the same visible path see distinct files; teardown does not touch a
  live sibling. Disposable test data is cleaned after the run stops
  on all exit paths, and explicitly retained results survive until
  released or until session teardown. Access outside scratch still
  follows normal policy.
- Exercise the policy and lifecycle through the private backend and Pi with
  two disposable roots. Verify one exact review per effect and distinguish
  denying an operation from declining to remember a directory.
