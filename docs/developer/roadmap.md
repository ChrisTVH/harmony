# Harmony roadmap

Only unshipped work is listed here. For current behavior, see the
[operator guide](../user/guides/setup.md).

## Next work

1. Extend [Patch confinement](reference/patch.md#optional-confinement-on-a-dedicated-tmpfs)
   beyond dedicated tmpfs if a suitable boundary is available. Ordinary
   project directories still require a trusted workspace.
2. Evaluate external validators separately from brokered application. The
   [native JSON syntax check](reference/secondary-checks.md) is not either of those.
3. The [read-only automation evaluation](design/automation-evaluation.md)
   now has offline fixtures. Keep the pilot disabled until real wake,
   project and profile authorization, and crash-recovery gates are met.
   [Manually resumed persistent goals](../user/guides/persistent-goals.md) remain separate
   and do not grant automation authority.

4. The [primary orchestration mode design](design/primary-orchestration.md)
   separates normal sessions from an opt-in root orchestrator. Define
   branch authorization and prove the child lifecycle in Pi before
   enabling it.

5. The [structured Memory pilot](../user/guides/memory.md) can capture
   explicit, supported declarations in Pi after local approval. Extend it
   only after independently verifying source attribution, mixed-message
   handling, and sensitive-data exclusion for free-form capture. Do not use
   a model's sensitivity classification as the sole persistence boundary.
   Structured topics already compact by keeping the latest authorized value
   per field. Arbitrary topic names and evidence-preserving free-text
   condensation need separate verification.

These next steps are not available capabilities until implemented and verified.
