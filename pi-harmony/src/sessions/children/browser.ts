import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  listChildSessions,
  openChildHistory,
  type ChildSessionRow,
} from "./inspect.ts";
import { interact } from "../../interaction/lifecycle.ts";
import { selectChildOption } from "../../tui/components/child-selector.ts";
import { notifyOperator } from "../../tui/host/operator.ts";

const PAGE_ROWS = 5;
const LIST_ROWS = 6;
const BACK = "Back to child sessions";
const CLOSE = "Close";
const OLDER_CHILDREN = "Older children";
const NEWER_CHILDREN = "Newer children";
const PREVIOUS_CHILD = "Previous child";
const NEXT_CHILD = "Next child";
const EARLIER = "Earlier text";
const LATER = "Later text";

function visibleText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (letter) => {
    if (letter === "\n") return "\n";
    if (letter === "\t") return "    ";
    return "\\u{" + letter.codePointAt(0)!.toString(16) + "}";
  });
}
function label(text: string, width: number): string {
  return truncateToWidth(visibleText(text).replaceAll("\n", " ").trim(), width);
}

export function createChildBrowser(
  home: string,
  load = { listChildSessions, openChildHistory },
) {
  let viewing = false;

  return async function browse(
    ctx: ExtensionCommandContext,
    available: () => boolean = () => true,
  ): Promise<void> {
    if (!ctx.hasUI || !ctx.isIdle() || viewing || !available()) return;
    const owner = ctx.sessionManager,
      parent = owner.getSessionId(),
      file = owner.getSessionFile(),
      leaf = owner.getLeafId(),
      cwd = ctx.cwd;
    if (!file || !leaf) {
      notifyOperator(
        ctx.ui,
        "Child sessions require an active saved primary session.",
        "info",
      );
      return;
    }
    const current = () =>
      available() &&
      ctx.isIdle() &&
      !ctx.signal?.aborted &&
      ctx.sessionManager === owner &&
      owner.getSessionId() === parent &&
      owner.getSessionFile() === file &&
      owner.getLeafId() === leaf &&
      ctx.cwd === cwd;
    viewing = true;
    try {
      await interact(ctx, ctx.signal, async (signal) => {
        const check = () => {
          signal.throwIfAborted();
          if (!current()) throw new Error("The primary branch changed.");
        };
        const menu = (title: string, choices: string[]) => {
          check();
          return selectChildOption(ctx, title, choices, signal);
        };
        check();
        const rows = await load.listChildSessions(ctx, home);
        check();
        if (!rows.length) {
          notifyOperator(
            ctx.ui,
            "No completed child sessions on this primary branch.",
            "info",
          );
          return;
        }
        let offset = 0;
        let selected = -1;
        while (true) {
          if (selected < 0) {
            const visible = rows.slice(offset, offset + LIST_ROWS);
            const labels = visible.map(
              (row, index) =>
                `${offset + index + 1}. ${label(row.title, 37)} · ${label(row.model, 26)} · ${row.round} turn(s) · ${row.id.slice(-8)}`,
            );
            const action = await menu(
              "Child sessions · Current primary branch",
              [
                ...labels,
                ...(offset ? [NEWER_CHILDREN] : []),
                ...(offset + LIST_ROWS < rows.length ? [OLDER_CHILDREN] : []),
                CLOSE,
              ],
            );
            check();
            if (!action || action === CLOSE) return;
            if (action === NEWER_CHILDREN && offset >= LIST_ROWS) {
              offset -= LIST_ROWS;
              continue;
            }
            if (action === OLDER_CHILDREN && offset + LIST_ROWS < rows.length) {
              offset += LIST_ROWS;
              continue;
            }
            const index = labels.indexOf(action);
            if (index < 0) return;
            selected = offset + index;
          }
          const row: ChildSessionRow = rows[selected]!;
          // Start at the newest reply. Navigation never sends a prompt or
          // swaps Pi's active writable session.
          let page: number | undefined;
          while (true) {
            check();
            const messages = await load.openChildHistory(ctx, home, row);
            check();
            const pages = messages.flatMap((message, index) => {
              const lines = wrapTextWithAnsi(visibleText(message.content), 70);
              return Array.from(
                { length: Math.max(1, Math.ceil(lines.length / PAGE_ROWS)) },
                (_, part) =>
                  [
                    `Turn ${Math.floor(index / 2) + 1} · ${message.role === "user" ? "Prompt" : "Reply"}`,
                    ...lines.slice(part * PAGE_ROWS, (part + 1) * PAGE_ROWS),
                  ].join("\n"),
              );
            });
            page = Math.min(
              page ?? Math.max(0, pages.length - 1),
              Math.max(0, pages.length - 1),
            );
            const action = await menu(
              [
                // Pi forwards the first dialog line to terminal status; keep it generic.
                "Child session · Read-only",
                label(row.title, 70),
                `${label(row.provider + "/" + row.model, 60)} · ${label(row.thinking, 20)} · ${row.round} turn(s)`,
                `ID: ${row.id} · Page ${page + 1}/${Math.max(1, pages.length)}`,
                pages[page] ?? "No completed messages.",
              ].join("\n"),
              [
                ...(page > 0 ? [EARLIER] : []),
                ...(page + 1 < pages.length ? [LATER] : []),
                ...(selected > 0 ? [PREVIOUS_CHILD] : []),
                ...(selected + 1 < rows.length ? [NEXT_CHILD] : []),
                BACK,
                CLOSE,
              ],
            );
            check();
            if (!action || action === CLOSE) return;
            if (action === EARLIER && page > 0) {
              page--;
              continue;
            }
            if (action === LATER && page + 1 < pages.length) {
              page++;
              continue;
            }
            if (action === PREVIOUS_CHILD && selected > 0) {
              selected--;
              break;
            }
            if (action === NEXT_CHILD && selected + 1 < rows.length) {
              selected++;
              break;
            }
            if (action === BACK) {
              offset = Math.floor(selected / LIST_ROWS) * LIST_ROWS;
              selected = -1;
              break;
            }
            return;
          }
        }
      });
    } catch {
      if (current())
        notifyOperator(
          ctx.ui,
          "That child session could not be verified. Reopen the child picker and try again.",
          "warning",
        );
    } finally {
      viewing = false;
    }
  };
}
