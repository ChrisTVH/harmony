import { spawnSync } from "node:child_process";
import { constants, fstatSync } from "node:fs";
import { open, opendir, unlink, type FileHandle } from "node:fs/promises";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";

export const SESSION_DIRECTORY = [".pi", "harmony", "sessions"];
const WRITER = /^writer\.[A-Za-z0-9]{10}$/u;
const FLOCK = "/usr/bin/flock";

async function privateFile(dir: FileHandle, name: string): Promise<FileHandle> {
  const file = await open(
    anchored(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat({ bigint: true });
    if (
      !info.isFile() ||
      Number(info.uid) !== process.getuid?.() ||
      (info.mode & 0o777n) !== 0o600n ||
      info.nlink !== 1n
    ) {
      throw new Error("Unsafe session writer lock.");
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

function tryLock(file: FileHandle): boolean {
  const result = spawnSync(FLOCK, ["-n", "-x", "3"], {
    stdio: ["ignore", "ignore", "ignore", file.fd],
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error("Session writer coordination unavailable.");
}

export class SessionWritersBusy extends Error {}

/** Use the launcher's lifetime lease, and keep new Pi writers out until the scan or cleanup is complete. */
export async function withExclusiveRetention<T>(
  home: string,
  use: () => Promise<T>,
): Promise<T> {
  const lease = process.env.HARMONY_RETENTION_LEASE;
  if (!lease || !WRITER.test(lease))
    throw new Error("Start Pi through the updated Harmony launcher.");
  const result = await withOperatorDirectory(
    home,
    [...SESSION_DIRECTORY, ".retention-writers"],
    false,
    async (dir) => {
      if (((await dir.stat()).mode & 0o777) !== 0o700)
        throw new Error("Unsafe session writer directory.");
      const gate = await privateFile(dir, "gate");
      try {
        if (!tryLock(gate)) throw new SessionWritersBusy();
        const own = await privateFile(dir, lease);
        try {
          const inherited = fstatSync(9, { bigint: true });
          const expected = await own.stat({ bigint: true });
          if (
            inherited.ino !== expected.ino ||
            inherited.dev !== expected.dev ||
            tryLock(own)
          ) {
            throw new Error("Pi does not hold its session writer lease.");
          }
        } finally {
          await own.close();
        }
        const entries = await opendir("/proc/self/fd/" + dir.fd);
        let count = 0;
        for await (const entry of entries) {
          if (++count > 4096)
            throw new Error("Too many session writer leases.");
          if (entry.name === lease || !WRITER.test(entry.name)) continue;
          const other = await privateFile(dir, entry.name);
          try {
            if (!tryLock(other)) throw new SessionWritersBusy();
            await unlink(anchored(dir, entry.name)); // A dead lease; the gate prevents a new writer taking it.
          } finally {
            await other.close();
          }
        }
        return { value: await use() };
      } finally {
        await gate.close();
      }
    },
  );
  if (!result) throw new Error("Session writer coordination unavailable.");
  return result.value;
}
