import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { NAME } from "../sessions/retention/files.ts";
import { SESSION_DIRECTORY } from "../sessions/retention/lock.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const LEASE = /^writer\.[A-Za-z0-9]{10}$/u;
type Context = Pick<ExtensionContext, "sessionManager" | "cwd">;

export function snapshotSession(
  ctx: Context,
): { sessionId: string; directory: string } | undefined {
  if (
    process.platform !== "linux" ||
    !LEASE.test(process.env.HARMONY_RETENTION_LEASE ?? "")
  )
    return;
  const root = join(homedir(), ...SESSION_DIRECTORY);
  const owner = ctx.sessionManager;
  const file = owner.getSessionFile();
  const sessionId = owner.getSessionId();
  if (
    owner.getSessionDir() !== root ||
    owner.getCwd() !== ctx.cwd ||
    !file ||
    dirname(file) !== root ||
    !ID.test(sessionId) ||
    NAME.exec(basename(file))?.[1] !== sessionId
  )
    return;
  return { sessionId, directory: join(root, ".snapshots", sessionId) };
}

export function snapshotTurn(
  ctx: Context,
): { sessionId: string; turnId: string } | undefined {
  const scope = snapshotSession(ctx);
  if (!scope) return;
  const entry = ctx.sessionManager
    .getBranch()
    .findLast((e) => e.type === "message" && e.message.role === "user");
  if (entry && ID.test(entry.id))
    return { sessionId: scope.sessionId, turnId: entry.id };
}

/** Missing state means a conversation-only undo; malformed or interrupted state must be checked by Rust. */
export async function hasSnapshotState(scope: {
  directory: string;
}): Promise<boolean> {
  try {
    await lstat(scope.directory);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
