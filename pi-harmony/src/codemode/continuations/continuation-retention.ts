import { lstat, readdir, rm, type FileHandle } from "node:fs/promises";
import { anchored } from "../../agents/operator-files.ts";
import { JOB_ID_PATTERN } from "../jobs/recovery.ts";

const ID = new RegExp(JOB_ID_PATTERN, "u");
const KEEP_MS = 360_000;

export async function pruneContinuations(
  dir: FileHandle,
  now = Date.now(),
): Promise<number> {
  const names = await readdir("/proc/self/fd/" + dir.fd);
  let retained = 0;
  let changed = false;
  for (const name of names) {
    if (!ID.test(name)) continue;
    const path = anchored(dir, name);
    const entry = await lstat(path).catch((error: unknown) => {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return;
      throw error;
    });
    if (!entry) continue;
    // Include a grace period beyond the longest possible job and detached lease.
    if (
      !entry.isDirectory() ||
      entry.uid !== process.getuid?.() ||
      (entry.mode & 0o777) !== 0o700 ||
      Math.max(entry.mtimeMs, entry.ctimeMs) > now - KEEP_MS
    ) {
      retained++;
      continue;
    }
    await rm(path, { recursive: true });
    changed = true;
  }
  if (changed) await dir.sync();
  return retained;
}
