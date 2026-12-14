# Capability design for secondary implementation and review

The [secondary adapter](secondary.md) implements the proposal and textual
review phase, without writes or commands. Steps covering applicable-plan
review, named checks, and brokered writes describe future work. There is
no delegated write operation or authorization token.

## Roles and authority

The operator defines profiles. “Implementer” and “reviewer” describe
responsibilities, not built-in privilege tiers. Markdown supplies
instructions; it does not grant permissions. The launcher defines the
profile ID, tools, and resource ceiling. Pi selects a single profile
for a job and runs a host broker; the worker receives only the projected
tool schemas, not a terminal, backend credentials, approval tokens, or
access to the primary's tool registry.

| Proposed capability | Implementer profile | Reviewer profile | Enforcement |
| --- | --- | --- | --- |
| Read an approved text snapshot | Optional | Optional | Exact paths allowed by primary and profile, captured and reviewed for this job; no live reads from the worker. |
| Ask the operator | Optional | Optional | Both policies permit it, the task allows it, and the operator answers locally. An answer grants no other permission. |
| Propose a patch | Optional | Off by default | Bounded inert patch text against approved inputs. Validate syntax and declared footprint locally; no reads or writes as a side effect. |
| Review a candidate | Optional | Optional | Sealed diff and explicitly approved evidence bound to one revision. A finding or verdict cannot authorize a mutation. |
| Request a named check | Off initially | Off initially | Future brokered operation: operator-configured check ID, no caller-supplied shell or arguments. Require verified read-only isolation, no host network, and separate review of disclosed results. |
| Apply, run arbitrary commands, delegate again | Not exposed | Not exposed | The primary/operator and existing backend retain effect authority. |

At each effect, **all three** must permit the actual resource: the named
primary policy, the configured secondary profile, and the exact job scope
approved by the operator. Evaluate each independently; a deny or missing
authority in any layer wins. A review requirement in any layer survives
an allow in another. An allow never suppresses an existing mandatory
review. Unknown action, malformed resource, missing policy, mismatched
workspace, and unverifiable filesystem identity deny. Do not treat a
visible tool, a model reply, or a remembered approval from another
operation as proof of authority.

The job scope binds a job ID, secondary profile and policy revision,
primary session/branch/model, worker destination, and project identity.
It includes exact sets of readable snapshots and potential patch targets,
not a wildcard granted by the task text. Keep paths root-relative and
canonical by the applicable backend rules. Approve disclosure separately
from mutation. Changing profile, policy, branch, model or destination,
or closing the job, invalidates pending effects and result delivery.
Revocation blocks new effects; it cannot retract bytes already disclosed
or undo a mutation already started.

## Implementation flow

1. **Capture.** Pi selects an authorized profile. Before sending evidence,
   show the exact task, recipient and captured bytes. Bind the snapshots
   to their normalized identity and revision; reject stale or substituted
   inputs where that identity matters for a later effect.
2. **Propose.** The implementer returns a bounded patch candidate. A local
   validator checks the declared footprint without opening live files or
   issuing an approval. Rename source and destination, deletions, and
   parents that would be created are separate authorized resources. The
   broker never turns a worker reply into a callback that performs work.
3. **Review.** Distinguish textual review of a proposal from review of an
   applicable plan. Seal the exact artifact and disclosed evidence, and
   bind findings and check receipts to its digest and input revisions.
   An applicable-plan review must bind the backend's canonical footprint,
   rendered diff, preimages, and workspace boundary. The same patch text
   can resolve differently when its inputs or formatting change; do not
   carry a plan verdict forward if any of those values differ. Textual
   review may remain as historical evidence, but is not a verdict on the
   applicable plan. Neither reviewer nor implementer receives an approval
   token.
4. **Apply separately.** A deliberate primary/operator action starts the
   existing [Patch review](patch.md#apply_patch) against the live workspace.
   Rust determines the actual footprint and rebuilds the plan. Recheck
   authority for all operations, show the exact diff, require an explicit
   operator decision, and verify the bound approval and workspace at the
   backend before writing. Do not show newly read preimages to the worker
   without a separate disclosure approval. Reject stale plans; do not
   regenerate and apply automatically.

   Before enabling this in a brokered workflow, add a distinct backend
   contract for the delegated job. The trusted host must bind a single-use
   authorization to the job and policy revisions, workspace identity,
   candidate digest, exact backend plan and the operator's positive
   decision. Rust must verify the host authority and the current scope
   against the actual affected resources, including source, destination,
   and new parents, before mutation. The current Patch approval value
   binds a plan; it is not proof of operator consent or delegated
   authority. Neither a UI-only preflight nor the existing ordinary
   Patch call can enforce this new contract by itself.

The first delivery supports proposals and review only, including in
ordinary repositories. It does not automatically apply their output or
alter the primary's current trusted-project behavior. Before connecting a
secondary job to any brokered write workflow, prove confinement and fail
closed; the verified [dedicated tmpfs mode](patch.md#optional-confinement-on-a-dedicated-tmpfs)
is the only candidate in scope today. It does not protect normal
repositories against concurrent external renames or make multi-file
writes transactional. A partial or unknown apply requires inspection,
not a retry.

## Implementation order and acceptance gates

1. Add a pure, typed policy intersection and a sealed artifact contract
   for proposals and evidence. Test allow, ask and deny in each layer,
   resource mismatches, and unchanged legacy profiles.
2. Wire proposal and review in Pi without writes. Test allowed proposal
   and review, out-of-scope files and rename endpoints, absent authority,
   denied disclosure, cross-job references, revision changes, and branch
   or destination changes. Include unchanged patch text against changed
   preimages: a textual review must not count as plan review. Verify no
   unapproved bytes reach the worker and no filesystem changes are
   produced by either profile.
3. Treat [named checks](secondary-checks.md) and brokered application
   separately. For checks,
   prove that authorized inputs are read-only, the host's credentials
   and writable project paths are unavailable, and stdout is not disclosed
   without approval. For writes, test cancellation before start, changed
   policy or mount, a reused or mismatched authorization, a plan with
   extra affected resources, and an ordinary Patch approval without job
   authority. Each must refuse without writing. An identical immutable
   candidate still requires the operator's review before the real effect. Do not enable either path
   until the corresponding acceptance tests pass in Pi with offline
   fixtures and the real local backend.
