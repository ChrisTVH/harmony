import { basename, dirname, join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SessionMenu } from "../../tui/screens/session-library.ts";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import { NAME, privateDirectory, statOptional } from "../retention/files.ts";
import { SESSION_DIRECTORY } from "../retention/lock.ts";
import {
  listChildSessions,
  openChildHistory,
  type ChildSessionRow,
} from "./inspect.ts";

const TITLE = "Child sessions · Current primary branch";
const EMPTY = "No completed child sessions on this primary branch.";
const FAILED =
  "Child session history could not be verified. Reopen the selector to try again.";
const PAGE_ROWS = 5;
const startupEntries = new Set([
  "model_change",
  "thinking_level_change",
  "session_info",
]);

function visibleText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (letter) => {
    if (letter === "\n") return "\n";
    if (letter === "\t") return "    ";
    return "\\u{" + letter.codePointAt(0)!.toString(16) + "}";
  });
}

function heading(text: string, width: number): string {
  return truncateToWidth(visibleText(text).replaceAll("\n", " ").trim(), width);
}

function empty(message: string): SessionMenu<never> {
  return { title: TITLE, rows: [], empty: message };
}

async function freshMissing(
  ctx: ExtensionCommandContext,
  home: string,
  file: string,
  id: string,
): Promise<boolean> {
  const root = join(home, ...SESSION_DIRECTORY);
  const manager = ctx.sessionManager;
  const header = manager.getHeader();
  if (
    manager.getSessionDir() !== root ||
    dirname(file) !== root ||
    NAME.exec(basename(file))?.[1] !== id ||
    header?.id !== id ||
    header.cwd !== ctx.cwd ||
    header.parentSession !== undefined ||
    manager.getCwd() !== ctx.cwd ||
    manager.getEntries().some((entry) => !startupEntries.has(entry.type))
  )
    return false;
  return (
    (await withOperatorDirectory(
      home,
      SESSION_DIRECTORY,
      false,
      async (dir) => {
        privateDirectory(await dir.stat({ bigint: true }));
        return !(await statOptional(anchored(dir, basename(file))));
      },
    )) === true
  );
}

function historyMenu(
  row: ChildSessionRow,
  messages: Awaited<ReturnType<typeof openChildHistory>>,
): SessionMenu<never> {
  const pages = messages.map((message, index) => {
    const lines = wrapTextWithAnsi(visibleText(message.content), 68);
    const count = Math.max(1, Math.ceil(lines.length / PAGE_ROWS));
    const label = `Turn ${Math.floor(index / 2) + 1} · ${message.role === "user" ? "Prompt" : "Reply"}`;
    return Array.from({ length: count }, (_, part) => ({
      label: count === 1 ? label : `${label} · ${part + 1}/${count}`,
      branch: {
        title: count === 1 ? label : `${label} · ${part + 1}/${count}`,
        rows: [],
        body: lines.slice(part * PAGE_ROWS, (part + 1) * PAGE_ROWS),
      },
    }));
  });
  return {
    title: "Child session · Read-only",
    body: [
      heading(row.title, 65),
      `${heading(row.provider + "/" + row.model, 52)} · ${row.round} turn(s)`,
    ],
    rows: pages.reverse().flat(),
    empty: "No completed messages.",
  };
}

export async function childLibrary(
  ctx: ExtensionCommandContext,
  home: string,
  signal: AbortSignal,
  current: () => boolean,
  load = { listChildSessions, openChildHistory },
): Promise<SessionMenu<never>> {
  const manager = ctx.sessionManager;
  const id = manager.getSessionId();
  const file = manager.getSessionFile();
  const leaf = manager.getLeafId();
  const cwd = ctx.cwd;
  const check = (reader: AbortSignal) => {
    signal.throwIfAborted();
    reader.throwIfAborted();
    ctx.signal?.throwIfAborted();
    if (
      !current() ||
      ctx.sessionManager !== manager ||
      manager.getSessionId() !== id ||
      manager.getSessionFile() !== file ||
      manager.getLeafId() !== leaf ||
      ctx.cwd !== cwd
    ) {
      throw new Error("The primary session changed.");
    }
  };
  check(signal);
  if (!file || !leaf) return empty(EMPTY);
  try {
    const initial = await freshMissing(ctx, home, file, id);
    check(signal);
    if (initial) return empty(EMPTY);
    const rows = await load.listChildSessions(ctx, home);
    check(signal);
    return {
      title: TITLE,
      empty: EMPTY,
      rows: rows.map((row) => ({
        label: heading(row.title, 58),
        detail: `${heading(row.model, 26)} · ${row.round} turn(s) · ${heading(row.id.slice(-8), 12)}`,
        search: heading(row.id, 64),
        load: async (reader: AbortSignal) => {
          check(reader);
          try {
            const messages = await load.openChildHistory(ctx, home, row);
            check(reader);
            return historyMenu(row, messages);
          } catch {
            check(reader);
            return empty(FAILED);
          }
        },
      })),
    };
  } catch {
    check(signal);
    return empty(FAILED);
  }
}
