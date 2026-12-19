import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { anchored } from "../agents/operator-files.ts";
import type { DelegationWorkspace } from "../agents/delegation/workspace.ts";

const database = "knowledge.sqlite3";
const directory =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function missing<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function sameDirectory(
  fd: FileHandle,
  identity: readonly [string, string],
): Promise<boolean> {
  const info = await fd.stat({ bigint: true });
  return (
    info.isDirectory() &&
    info.dev.toString() === identity[0] &&
    info.ino.toString() === identity[1]
  );
}

/** Compare metadata only. Pin the verified root and child directory, and never follow SQLite sidecar symlinks. */
export async function knowledgeAsideFingerprint(
  scope: DelegationWorkspace,
): Promise<string> {
  const root = await open(scope.root, directory);
  try {
    if (!(await sameDirectory(root, scope.root_identity)))
      throw new Error("Project directory changed.");
    if (scope.cwd !== scope.root) {
      const cwd = await open(scope.cwd, directory);
      try {
        if (!(await sameDirectory(cwd, scope.cwd_identity)))
          throw new Error("Working directory changed.");
      } finally {
        await cwd.close();
      }
    }
    const dbDir = await missing(open(anchored(root, ".harmony"), directory));
    if (!dbDir) return "missing";
    try {
      const owner = BigInt(process.getuid?.() ?? -1);
      const info = await dbDir.stat({ bigint: true });
      if (info.uid !== owner || (info.mode & 0o077n) !== 0n)
        throw new Error("Unsafe Knowledge directory.");
      const parts = [info.dev.toString(), info.ino.toString()];
      for (const name of [
        database,
        database + "-wal",
        database + "-journal",
        ".gitignore",
      ]) {
        const file = await missing(
          lstat(anchored(dbDir, name), { bigint: true }),
        );
        if (!file) {
          if (name === database) return "missing";
          parts.push("-");
          continue;
        }
        if (
          !file.isFile() ||
          file.uid !== owner ||
          file.nlink !== 1n ||
          (file.mode & 0o077n) !== 0n
        ) {
          throw new Error("Unsafe Knowledge database metadata.");
        }
        parts.push(
          [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"),
        );
      }
      return parts.join("/");
    } finally {
      await dbDir.close();
    }
  } finally {
    await root.close();
  }
}
