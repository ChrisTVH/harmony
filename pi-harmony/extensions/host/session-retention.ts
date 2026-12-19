import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { RestoreArchive } from "../../src/sessions/dashboard.ts";
import type { CommandRoute } from "../../src/commands/router.ts";
import { readSessionRetentionPreferences } from "../../src/preferences/operator.ts";
import {
  applyFamilyAutoRetention,
  planFamilyAutoRetention,
} from "../../src/sessions/families/auto-retention.ts";
import { pruneOrphanLibraryMetadata } from "../../src/sessions/library.ts";
import { quotedField } from "../../src/interaction/quote.ts";
import { previewRetention } from "../../src/sessions/retention/policy.ts";
import {
  advanceEmptyRetentionScan,
  applyRetention,
  planRetention,
} from "../../src/sessions/retention/archive.ts";
import {
  SessionWritersBusy,
  withExclusiveRetention,
} from "../../src/sessions/retention/lock.ts";
import {
  listRestoreCandidates,
  restoreSession,
  type RestoreResult,
} from "../../src/sessions/retention/restore.ts";
import { confirmYesNo } from "../../src/tui/components/confirm-yes-no.ts";
import {
  confirmChoice,
  notifyOperator,
  selectOption,
} from "../../src/tui/host/operator.ts";

async function waitForStartupScan(
  pending: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const stop = AbortSignal.any([
    AbortSignal.timeout(3_000),
    ...(signal ? [signal] : []),
  ]);
  if (stop.aborted) return;
  const interrupted = Promise.withResolvers<void>();
  const cancel = () => interrupted.resolve();
  stop.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([pending, interrupted.promise]);
  } finally {
    stop.removeEventListener("abort", cancel);
  }
}

export function registerSessionRetention(pi: ExtensionAPI): {
  routes: CommandRoute[];
  restore?: RestoreArchive;
} {
  if (process.platform !== "linux") return { routes: [] };
  let generation = 0;
  let lifetime = new AbortController();
  const home = homedir();
  const root = join(home, ".pi", "harmony", "sessions");
  let running = false;
  let startupScan: Promise<void> | undefined;
  async function run(
    ctx: ExtensionContext,
    mode: "startup" | "preview" | "cleanup",
  ): Promise<void> {
    const startup = mode === "startup";
    if (!ctx.hasUI || (startup && running)) return;
    const token = generation;
    const owner = ctx.sessionManager;
    const active = owner.getSessionId();
    const cwd = ctx.cwd;
    const file = owner.getSessionFile();
    if (owner.getSessionDir() !== root || !file || dirname(file) !== root) {
      if (!startup)
        notifyOperator(
          ctx.ui,
          "Session retention requires a saved session in Harmony's default directory.",
          "warning",
        );
      return;
    }
    const original = ctx.signal;
    const signal = original
      ? AbortSignal.any([original, lifetime.signal])
      : lifetime.signal;
    const current = () =>
      !signal.aborted &&
      token === generation &&
      ctx.sessionManager === owner &&
      owner.getSessionId() === active &&
      owner.getSessionFile() === file &&
      owner.getSessionDir() === root &&
      ctx.cwd === cwd;
    if (!startup && startupScan) await waitForStartupScan(startupScan, signal);
    if (!current()) return;
    if (running) {
      if (!startup)
        notifyOperator(
          ctx.ui,
          "A session retention operation is already in progress.",
          "warning",
        );
      return;
    }
    const exclude = { id: active, filename: basename(file) };
    const now = Date.now();
    const initial = startup ? Promise.withResolvers<void>() : undefined;
    if (initial) startupScan = initial.promise;
    running = true;
    try {
      if (startup) {
        // Metadata-only maintenance is independent of transcript retention.
        await withExclusiveRetention(home, () =>
          pruneOrphanLibraryMetadata(home, current),
        ).catch(() => {});
      }
      const policy = await readSessionRetentionPreferences(cwd);
      if (!current()) return;
      if (!policy) {
        if (!startup)
          notifyOperator(
            ctx.ui,
            "Session retention requires valid preferences.",
            "warning",
          );
        return;
      }
      if (startup && (!policy.auto_cleanup || !policy.startup_check_hours))
        return;
      if (mode === "preview") {
        const preview = await previewRetention(home, exclude, policy, now);
        if (!current()) return;
        const count = preview?.truncated
          ? `At least ${preview.candidates} (partial scan)`
          : String(preview?.candidates ?? 0);
        notifyOperator(
          ctx.ui,
          `Session retention preview: ${count} inactive session(s). No sessions changed.`,
          "info",
        );
        return;
      }
      const review = await withExclusiveRetention(home, async () => {
        if (!current()) return;
        if (!startup)
          await pruneOrphanLibraryMetadata(home, current).catch(() => {});
        if (
          startup &&
          !(await previewRetention(home, exclude, policy, now, current))
        )
          return;
        const planned = await planRetention(home, exclude, policy, now);
        const families = await planFamilyAutoRetention(
          home,
          cwd,
          exclude,
          policy,
          now,
          planned.familyCandidates,
          current,
        ).catch(
          () =>
            ({
              archive: undefined,
              quotaFull: false,
              unavailable: true,
            }) as const,
        );
        if (!families.archive)
          await advanceEmptyRetentionScan(home, planned, current);
        return { plan: planned, families };
      });
      if (!current() || !review) return;
      const { plan, families } = review;
      const family = families.archive;
      if ("unavailable" in families)
        notifyOperator(
          ctx.ui,
          "Family archive storage could not be verified; families were kept.",
          "warning",
        );
      if (families.quotaFull)
        notifyOperator(
          ctx.ui,
          "Family archive quota reached. No archives will be evicted to make space.",
          "warning",
        );
      const summary =
        `Archive ${plan.archive.length} inactive session(s); permanently delete ${plan.purge.length} expired archive(s).` +
        (family
          ? ` Archive one verified family: ${quotedField(family.id)} (${family.children} child session(s)). No family will be permanently deleted.`
          : "") +
        (plan.more
          ? " This pass is limited; run cleanup again for the rest."
          : "");
      if (!plan.archive.length && !plan.purge.length && !family) {
        if (!startup || plan.more)
          notifyOperator(
            ctx.ui,
            plan.more
              ? "No eligible sessions in this bounded scan. Remaining sessions were left unchanged."
              : "No eligible sessions or archives. Linked or otherwise protected sessions are kept.",
            "info",
          );
        return;
      }
      // A real retention operation may ask for review. Do not make another
      // operator command wait indefinitely for that review to finish.
      initial?.resolve();
      if (
        (!startup || policy.confirm_auto_cleanup) &&
        !(await (ctx.mode === "tui" && plan.purge.length
          ? confirmYesNo(
              ctx.ui,
              "Clean up Harmony sessions?",
              [{ label: "", value: summary }],
              signal,
            )
          : confirmChoice(ctx.ui, "Clean up Harmony sessions?", summary, {
              signal,
            })))
      )
        return;
      if (!current()) return;
      const result = await withExclusiveRetention(home, async () => {
        const fresh = await readSessionRetentionPreferences(cwd);
        if (!current() || JSON.stringify(fresh) !== JSON.stringify(policy)) {
          return {
            archived: 0,
            deleted: 0,
            skipped: 0,
            stopped: true,
            auxiliaryPending: undefined,
            scanPending: undefined,
            familyResult: undefined,
          };
        }
        const ordinary = await applyRetention(
          home,
          exclude,
          policy,
          now,
          plan,
          current,
        );
        if (ordinary.stopped || !current())
          return { ...ordinary, familyResult: undefined };
        let familyResult;
        try {
          familyResult = await applyFamilyAutoRetention(
            home,
            exclude,
            families,
            current,
          );
        } catch {
          familyResult = "unverified" as const;
        }
        if (familyResult === "done") {
          try {
            await advanceEmptyRetentionScan(home, plan, current);
          } catch {
            ordinary.scanPending = true;
          }
        }
        return { ...ordinary, familyResult };
      });
      if (!current()) return;
      if (result.familyResult === "done")
        notifyOperator(
          ctx.ui,
          "Session cleanup archived one verified family. No family was permanently deleted.",
          "info",
        );
      else if (result.familyResult)
        notifyOperator(
          ctx.ui,
          "Family archival did not complete. Check its archive and live state before retrying.",
          "warning",
        );
      if (result.auxiliaryPending && current()) {
        notifyOperator(
          ctx.ui,
          "Some auxiliary session data could not be removed after the archives were permanently deleted.",
          "warning",
        );
      }
      if (result.scanPending && current())
        notifyOperator(
          ctx.ui,
          "Could not save the next retention scan position.",
          "warning",
        );
      const skipped = result.skipped
        ? ` ${result.skipped} action(s) skipped; protected or changed files were kept.`
        : "";
      if (result.stopped && current())
        notifyOperator(
          ctx.ui,
          "Session cleanup stopped because the reviewed state changed.",
          "warning",
        );
      if (!startup || (policy.notify_auto_deletion && result.deleted > 0)) {
        notifyOperator(
          ctx.ui,
          `Session cleanup: archived ${result.archived}; permanently deleted ${result.deleted}.${skipped}`,
          "info",
        );
      } else if (result.skipped && !result.archived) {
        notifyOperator(
          ctx.ui,
          "Session cleanup kept protected or changed sessions.",
          "info",
        );
      }
    } catch (error) {
      if (!current()) return;
      const warning =
        error instanceof SessionWritersBusy
          ? "Close the other Harmony Pi windows and try again."
          : "Check that you started Pi with the updated Harmony launcher and that its session directories and files are valid.";
      if (
        !startup ||
        (!(error instanceof SessionWritersBusy) &&
          process.env.HARMONY_RETENTION_LEASE)
      ) {
        notifyOperator(
          ctx.ui,
          `Session cleanup unavailable. ${warning}`,
          "warning",
        );
      }
    } finally {
      running = false;
      if (initial) {
        startupScan = undefined;
        initial.resolve();
      }
    }
  }
  async function runRestore(
    ctx: ExtensionContext,
    exact?: string,
  ): Promise<void> {
    if (!ctx.hasUI || !ctx.isIdle()) return;
    const token = generation,
      owner = ctx.sessionManager,
      id = owner.getSessionId();
    const file = owner.getSessionFile(),
      cwd = ctx.cwd,
      leaf = owner.getLeafId();
    const original = ctx.signal;
    const signal = original
      ? AbortSignal.any([original, lifetime.signal])
      : lifetime.signal;
    if (
      owner.getSessionDir() !== root ||
      !file ||
      dirname(file) !== root ||
      owner.getCwd() !== cwd
    ) {
      notifyOperator(
        ctx.ui,
        "Session restore requires a saved session in Harmony's default directory.",
        "warning",
      );
      return;
    }
    const current = () =>
      !signal.aborted &&
      token === generation &&
      ctx.isIdle() &&
      ctx.sessionManager === owner &&
      ctx.cwd === cwd &&
      owner.getCwd() === cwd &&
      owner.getSessionDir() === root &&
      owner.getLeafId() === leaf &&
      owner.getSessionId() === id &&
      owner.getSessionFile() === file;
    if (startupScan) await waitForStartupScan(startupScan, signal);
    if (!current()) return;
    if (running) {
      notifyOperator(
        ctx.ui,
        "A session retention operation is already in progress.",
        "warning",
      );
      return;
    }
    running = true;
    try {
      const { entries, more } = await withExclusiveRetention(home, () =>
        listRestoreCandidates(home, exact, { cwd, current }),
      );
      if (!current()) return;
      if (!entries.length) {
        notifyOperator(
          ctx.ui,
          exact
            ? "That Harmony archive is unavailable."
            : more
              ? "No archives for this project in the recent scan. Enter the exact archive filename for an older one."
              : "No Harmony session archives are available for this project.",
          "info",
        );
        return;
      }
      const choice =
        exact ??
        (await selectOption(
          ctx.ui,
          more
            ? "Restore a recent archive (pass the exact filename for an older archive)"
            : "Restore a Harmony session archive",
          [...entries.map((item) => item.name), "Cancel"],
          { signal },
        ));
      const item = entries.find((candidate) => candidate.name === choice);
      if (
        !current() ||
        !item ||
        !(await confirmChoice(
          ctx.ui,
          "Restore this Harmony session?",
          `Restore ${item.source} for project ${quotedField(cwd)}. The gzip is removed only after the restored copy is safe. No existing session is replaced.`,
          { signal },
        ))
      )
        return;
      if (!current()) return;
      const result = await withExclusiveRetention(home, () =>
        restoreSession(
          home,
          item,
          { id, filename: basename(file) },
          current,
          cwd,
        ),
      );
      const messages: Record<RestoreResult, string> = {
        restored:
          "Session restored. Open it from Pi's session picker when ready.",
        conflict:
          "Restore refused: a session with that name or ID already exists.",
        changed:
          "Restore stopped because the reviewed archive or current session changed.",
        invalid:
          "Restore refused: the archive is damaged, exceeds the limit, or is not a supported Pi session.",
        "restore-unconfirmed":
          "Restore could not be verified. The gzip was kept; check the session directory before retrying.",
        "archive-unconfirmed":
          "Session restored, but removal of the gzip copy could not be confirmed.",
      };
      if (current())
        notifyOperator(
          ctx.ui,
          messages[result],
          result === "restored" ? "info" : "warning",
        );
    } catch (error) {
      if (!current()) return;
      const message =
        error instanceof SessionWritersBusy
          ? "Close the other Harmony Pi windows and try again."
          : "Check the Harmony launcher and the private session directories.";
      notifyOperator(
        ctx.ui,
        `Session restore unavailable. ${message}`,
        "warning",
      );
    } finally {
      running = false;
    }
  }

  pi.on("session_start", (event, ctx) => {
    ++generation;
    lifetime.abort();
    lifetime = new AbortController();
    if (event.reason === "startup") void run(ctx, "startup");
  });
  pi.on("session_shutdown", () => {
    ++generation;
    lifetime.abort();
  });
  return {
    restore: runRestore,
    routes: [
      {
        group: "sessions",
        action: "retention-preview",
        description: "Preview inactive Harmony sessions without changing them.",
        async run(ctx) {
          await run(ctx, "preview");
        },
      },
      {
        group: "sessions",
        action: "cleanup",
        description: "Review and clean up expired Harmony sessions.",
        async run(ctx) {
          await run(ctx, "cleanup");
        },
      },
    ],
  };
}
