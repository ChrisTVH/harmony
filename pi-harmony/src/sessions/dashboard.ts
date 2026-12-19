import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  archiveReviewedSession,
  deleteReviewedSession,
  findRemovableSession,
  SESSION_ID_INPUT,
  SessionAuxiliaryCleanupError,
  sessionRemovalEligible,
  suggestSessionIds,
} from "./session-delete.ts";
import {
  withExclusiveRetention,
  SessionWritersBusy,
} from "./retention/lock.ts";
import {
  createRestoreSuggestions,
  findRestoreCandidateById,
  restoreSession,
  validArchiveName,
} from "./retention/restore.ts";
import { createChildBrowser } from "./children/browser.ts";
import { childLibrary } from "./children/library.ts";
import { confirmYesNo } from "../tui/components/confirm-yes-no.ts";
import { sessionAutocomplete } from "../tui/editor/session-autocomplete.ts";
import { addAutocomplete, notifyOperator } from "../tui/host/operator.ts";
import { interact } from "../interaction/lifecycle.ts";
import { quotedField } from "../interaction/quote.ts";
import { showSessionLibrary } from "../tui/screens/session-library.ts";
import {
  listLibrarySessions,
  revalidateLibrarySession,
  type LibrarySession,
} from "./library.ts";
import { libraryMenu } from "./library-menu.ts";

type CrossProjectOpen = (
  ctx: ExtensionCommandContext,
  session: LibrarySession,
) => boolean;

export const SESSION_USAGE =
  "Usage: /session, /session stats, /session children, /session {delete|archive} <ID>, or /session restore [ID|archive filename].";

type SessionMutation = "delete" | "archive" | "restore";
export type RestoreArchive = (
  ctx: ExtensionCommandContext,
  exact?: string,
) => Promise<void>;

export function createSessionDashboard(
  home = homedir(),
  openOtherProject?: CrossProjectOpen,
  restoreArchive?: RestoreArchive,
) {
  const root = join(home, ".pi", "harmony", "sessions");
  let generation = 0;
  let running = false;
  const browse = createChildBrowser(home);
  const children = async (ctx: ExtensionCommandContext, fromManage = false) => {
    if (running && !fromManage) return;
    const token = generation;
    if (ctx.mode !== "tui") return browse(ctx, () => generation === token);
    const owner = ctx.sessionManager,
      id = owner.getSessionId(),
      file = owner.getSessionFile(),
      leaf = owner.getLeafId();
    const cwd = ctx.cwd;
    const current = () =>
      token === generation &&
      ctx.isIdle() &&
      !ctx.signal?.aborted &&
      ctx.sessionManager === owner &&
      owner.getSessionId() === id &&
      owner.getSessionFile() === file &&
      owner.getLeafId() === leaf &&
      ctx.cwd === cwd;
    await interact(ctx, ctx.signal, async (signal) => {
      // Start with the same inline branch used from /session.
      const menu = await childLibrary(ctx, home, signal, current);
      if (current() && !signal.aborted)
        return showSessionLibrary(ctx.ui, menu, signal);
    });
  };

  function onSessionStart(ctx: ExtensionContext, autocomplete = true): void {
    ++generation;
    if (ctx.mode !== "tui" || !autocomplete) return;
    const archived = createRestoreSuggestions(home);
    const suggest = async (prefix: string, restore: boolean) => {
      const token = generation;
      const owner = ctx.sessionManager;
      const file = owner.getSessionFile();
      if (
        running ||
        !ctx.isIdle() ||
        !file ||
        owner.getSessionDir() !== root ||
        dirname(file) !== root
      )
        return [];
      const active = { id: owner.getSessionId(), filename: basename(file) };
      const cwd = owner.getCwd();
      const ids = await (restore
        ? archived(cwd, prefix, active)
        : suggestSessionIds(home, cwd, prefix, active));
      const named = ids.length
        ? await listLibrarySessions(home, ids).catch(() => [])
        : [];
      const titles = new Map(
        named
          .filter((entry) => entry.cwd === cwd && entry.archived === restore)
          .map((entry) => [entry.id, entry.title]),
      );
      return token === generation &&
        ctx.sessionManager === owner &&
        owner.getSessionFile() === file &&
        owner.getSessionId() === active.id &&
        owner.getCwd() === cwd &&
        ctx.isIdle() &&
        !running
        ? ids.map((id) => ({
            id,
            title:
              id === active.id
                ? (owner.getSessionName() ?? titles.get(id))
                : titles.get(id),
          }))
        : [];
    };
    addAutocomplete(ctx.ui, (base) =>
      sessionAutocomplete(
        base,
        (prefix) => suggest(prefix, false),
        () => ctx.sessionManager.getSessionId(),
        (prefix) => suggest(prefix, true),
      ),
    );
  }

  async function run(
    ctx: ExtensionCommandContext,
    requestedId?: string,
    mutation: SessionMutation = "delete",
  ): Promise<void> {
    if (ctx.mode !== "tui" || running || !ctx.isIdle()) return;
    running = true;
    const owner = ctx.sessionManager;
    const id = owner.getSessionId();
    const file = owner.getSessionFile();
    const cwd = owner.getCwd();
    const leaf = owner.getLeafId();
    const token = generation;
    const current = () =>
      token === generation &&
      ctx.isIdle() &&
      ctx.sessionManager === owner &&
      owner.getCwd() === cwd &&
      ctx.cwd === cwd &&
      owner.getSessionId() === id &&
      owner.getSessionFile() === file &&
      owner.getLeafId() === leaf &&
      !ctx.signal?.aborted;
    try {
      const manage =
        !!file && owner.getSessionDir() === root && dirname(file) === root;
      let selection: LibrarySession | undefined;
      if (requestedId === undefined) {
        if (!manage) {
          notifyOperator(
            ctx.ui,
            "The session browser requires Harmony’s default session directory.",
            "info",
          );
          return;
        }
        const entries = await listLibrarySessions(home);
        if (!current()) return;
        const action = await interact(ctx, ctx.signal, (signal) =>
          showSessionLibrary(
            ctx.ui,
            libraryMenu(
              entries,
              cwd,
              id,
              file && basename(file),
              (loadSignal) =>
                childLibrary(
                  ctx,
                  home,
                  AbortSignal.any([signal, loadSignal]),
                  current,
                ),
            ),
            signal,
          ),
        );
        if (!action || !current()) return;
        selection = action.session;
        if (!(await revalidateLibrarySession(home, selection)) || !current()) {
          if (current())
            notifyOperator(
              ctx.ui,
              "That session changed. Reopen /session and try again.",
              "warning",
            );
          return;
        }
        if (action.kind === "open" || action.kind === "open-children") {
          if (selection.cwd !== cwd) {
            const approved = await confirmYesNo(
              ctx.ui,
              "Open this session in another project?",
              [
                { label: "Session", value: selection.title ?? selection.id },
                { label: "Project", value: quotedField(selection.cwd) },
              ],
              ctx.signal,
            );
            if (!approved || !current()) return;
            if (
              !(await revalidateLibrarySession(home, selection)) ||
              !current()
            )
              return;
            if (!openOtherProject?.(ctx, selection)) {
              notifyOperator(
                ctx.ui,
                "Open this project with the same launcher settings, then select the session there.",
                "warning",
              );
            }
            return;
          }
          await ctx.switchSession(
            join(root, selection.name),
            action.kind === "open-children"
              ? { withSession: (replacement) => children(replacement, true) }
              : undefined,
          );
          return;
        }
        if (
          action.kind !== "archive" &&
          action.kind !== "delete" &&
          action.kind !== "restore"
        )
          return;
        mutation = action.kind;
        requestedId = selection.id;
      }
      const targetCwd = selection?.cwd ?? cwd;
      if (!file || !manage) {
        if (requestedId !== undefined)
          notifyOperator(
            ctx.ui,
            "Session changes require a saved session in Harmony’s default directory.",
            "warning",
          );
        return;
      }

      const active = { id, filename: basename(file) };
      const targetId = requestedId;
      if (!targetId) return;
      if (mutation === "restore") {
        const archive = await withExclusiveRetention(home, () =>
          findRestoreCandidateById(home, targetId),
        );
        if (!current()) return;
        if (
          !archive ||
          (selection && archive.identity !== selection.identity)
        ) {
          notifyOperator(
            ctx.ui,
            "No unique Harmony archive has that ID.",
            "warning",
          );
          return;
        }
        if (
          !(await confirmYesNo(
            ctx.ui,
            "Restore this session?",
            [
              { label: "Session", value: selection?.title ?? targetId },
              { label: "ID", value: targetId },
              { label: "Project", value: quotedField(targetCwd) },
              { label: "", value: "Existing sessions are not replaced." },
            ],
            ctx.signal,
          )) ||
          !current()
        )
          return;
        const result = await withExclusiveRetention(home, () =>
          restoreSession(home, archive, active, current, targetCwd),
        );
        if (!current()) return;
        const message = {
          restored: "Session restored. Open it from /session.",
          conflict: "Restore refused: a conflicting session or archive exists.",
          changed:
            "Restore stopped because the archive or current session changed.",
          invalid:
            "Restore refused: the archive is invalid, too large, or belongs to another project.",
          "restore-unconfirmed":
            "Restore could not be verified. The archive was kept.",
          "archive-unconfirmed":
            "Session restored, but archive removal could not be confirmed.",
        }[result];
        notifyOperator(
          ctx.ui,
          message,
          result === "restored" ? "info" : "warning",
        );
        return;
      }
      const selected = await withExclusiveRetention(home, () =>
        findRemovableSession(home, targetCwd, targetId),
      );
      if (!current()) return;
      if (
        !selected ||
        (selection && selected.identity !== selection.identity)
      ) {
        notifyOperator(
          ctx.ui,
          "That saved session changed, is linked, or is not eligible for removal.",
          "warning",
        );
        return;
      }
      const deletingCurrent =
        selected.name === active.filename && selected.id === id;
      if (
        !(await withExclusiveRetention(home, () =>
          sessionRemovalEligible(home, targetCwd, selected),
        ))
      ) {
        notifyOperator(
          ctx.ui,
          "Session kept. It may be linked, in use, or changed since it was listed.",
          "warning",
        );
        return;
      }
      if (!current()) return;
      const archiving = mutation === "archive";
      const confirmed = await confirmYesNo(
        ctx.ui,
        archiving
          ? "Archive this session?"
          : "Permanently delete this session?",
        [
          { label: "Session", value: selected.title ?? selected.id },
          { label: "ID", value: selected.id },
          { label: "Project", value: quotedField(targetCwd) },
          {
            label: "Kind",
            value: deletingCurrent ? "Current session" : "Saved session",
          },
          {
            label: "",
            value: [
              deletingCurrent ? "A fresh session opens first." : "",
              archiving
                ? "The transcript and any Patch snapshots move to a verified archive."
                : "This transcript and any Patch snapshots without another recoverable copy will be permanently deleted.",
            ]
              .filter(Boolean)
              .join(" "),
          },
        ],
        ctx.signal,
      );
      if (!confirmed || !current()) return;

      const remove = async (
        target: ExtensionContext,
        stillCurrent: () => boolean,
      ): Promise<void> => {
        try {
          const activePath = target.sessionManager.getSessionFile();
          const nextId = target.sessionManager.getSessionId();
          if (
            !activePath ||
            target.sessionManager.getSessionDir() !== root ||
            dirname(activePath) !== root ||
            target.sessionManager.getCwd() !== cwd ||
            !stillCurrent() ||
            activePath === join(root, selected.name) ||
            nextId === selected.id
          ) {
            notifyOperator(
              target.ui,
              "Session kept: the active session could not be verified.",
              "warning",
            );
            return;
          }
          const removed = await withExclusiveRetention(home, () =>
            (archiving ? archiveReviewedSession : deleteReviewedSession)(
              home,
              targetCwd,
              selected,
              { id: nextId, filename: basename(activePath) },
              stillCurrent,
            ),
          );
          notifyOperator(
            target.ui,
            removed
              ? (deletingCurrent ? "New session started. " : "") +
                  (archiving ? "Session archived." : "Session deleted.")
              : "Session kept because it changed or is protected.",
            removed ? "info" : "warning",
          );
        } catch (error) {
          if (error instanceof SessionAuxiliaryCleanupError) {
            notifyOperator(
              target.ui,
              "Session deleted, but some auxiliary session data could not be removed.",
              "warning",
            );
          } else reportFailure(target, error);
        }
      };
      if (!deletingCurrent) {
        await remove(ctx, current);
        return;
      }
      const result = await ctx.newSession({
        withSession: async (replacement) => {
          const replacementOwner = replacement.sessionManager;
          const replacementId = replacementOwner.getSessionId();
          const replacementFile = replacementOwner.getSessionFile();
          const replacementToken = generation;
          await remove(
            replacement,
            () =>
              generation === replacementToken &&
              replacement.isIdle() &&
              replacementOwner.getSessionId() === replacementId &&
              replacementOwner.getSessionFile() === replacementFile &&
              !replacement.signal?.aborted,
          );
        },
      });
      if (result.cancelled && current())
        notifyOperator(
          ctx.ui,
          "New session cancelled. The current transcript was kept.",
          "info",
        );
    } catch (error) {
      if (current()) reportFailure(ctx, error);
    } finally {
      running = false;
    }
  }

  function reportFailure(ctx: ExtensionContext, error: unknown): void {
    notifyOperator(
      ctx.ui,
      error instanceof SessionWritersBusy
        ? "Close other Harmony Pi windows before changing a session."
        : "The session change could not be verified. Check the session list before trying again.",
      "warning",
    );
  }

  async function command(
    input: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    if (!ctx.hasUI) return;
    const [action, target, ...rest] = input.trim().split(/[ \t]+/u);
    if (input.length <= 270 && !/[\r\n]/u.test(input) && rest.length === 0) {
      if (!action) return run(ctx);
      if (!target && action === "children") return children(ctx);
      if (
        action === "restore" &&
        (!target || validArchiveName(target)) &&
        restoreArchive
      )
        return restoreArchive(ctx, target);
      if (
        target &&
        SESSION_ID_INPUT.test(target) &&
        (action === "delete" || action === "archive" || action === "restore")
      ) {
        return run(ctx, target, action);
      }
    }
    notifyOperator(ctx.ui, SESSION_USAGE, "info");
  }
  return {
    command,
    onSessionStart,
    onSessionShutdown: () => {
      ++generation;
    },
  };
}
