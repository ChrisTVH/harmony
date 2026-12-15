# Secondary proposals and review

Harmony supports [read-only secondary jobs](../../user/guides/secondary.md),
inert patch proposals, textual review and
[native JSON checks](../reference/secondary-checks.md). Applicable-plan
review, external validators and delegated writes are not available.

## Roles and authority

Implementer and reviewer are operator-defined profiles, not privilege
tiers. Each effect needs all three: primary policy, secondary profile and
the exact job scope approved by the operator. A deny wins and a mandatory
review cannot be waived. Tool visibility, Markdown, worker output and saved
approvals from other operations are not authority.

Bind the job to its original profile, policy, branch, model, destination
and physical workspace. Authorize and show the exact task, recipient and
snapshot bytes before disclosure. Revocation prevents future dispatch and
delivery; it cannot recall disclosed data.

## Implementation flow

1. **Capture.** Take only approved snapshots. Bind evidence to its identity
   and revision. The worker has no live files, terminal, credentials or
   access to the primary tool registry.
2. **Propose.** Validate syntax and the declared footprint without writing.
   Move endpoints, deletions and prospective parent directories need
   separate coverage. Seal the candidate and evidence by digest.
3. **Review.** Bind findings to the exact candidate and evidence. A textual
   review is not a verdict on applicability: the same text can resolve
   differently against changed preimages, formatting or workspace.
4. **Apply separately.** The primary or operator starts a fresh
   [Patch preview and approval](../reference/patch.md#apply_patch). The
   reviewer receives no write token. Re-disclose new evidence only with
   consent; never regenerate and apply automatically on a stale plan.

## Implementation order and acceptance gates

For brokered writes, first prove confinement. The
[dedicated tmpfs mode](../reference/patch.md#optional-confinement-on-a-dedicated-tmpfs)
is the only verified filesystem-wide boundary here. It does not cover
ordinary workspaces under concurrent external renames or provide transactions.

A future backend contract must bind one authorization to the job and
policy revisions, workspace, candidate digest, current plan and operator
decision. Rust must verify all affected paths, including new parents.
The ordinary Patch approval value is not delegated authority.

Require offline Pi tests for cancellation, scope and mount changes,
authorization reuse, extra affected resources, and ordinary Patch approval
without job authority. All must refuse without writes. Evaluate external
validators separately using fixed operations and sealed snapshots.
