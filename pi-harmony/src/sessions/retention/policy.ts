import { randomUUID } from "node:crypto";
import {
  lstat,
  open,
  opendir,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import {
  anchored,
  readOperatorFile,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import type { SessionRetentionPreferences } from "../../preferences/schema.ts";

const DIRECTORY = [".pi", "harmony", "sessions"];
const MARKER = ".retention-preview-ms";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_ENTRIES = 2048;
// Pi uses the ISO timestamp with colons and dots replaced by hyphens, then its session ID (normally UUIDv7).
const NATIVE_SESSION =
  /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\.jsonl(?![\s\S])/u;

interface ActiveSession {
  id: string;
  filename: string;
}

interface Preview {
  candidates: number;
  truncated: boolean;
}

export function startupPreviewDue(
  now: number,
  last: number | undefined,
  hours: number,
): boolean {
  // A backward wall-clock correction must not suspend previews indefinitely.
  return (
    hours > 0 &&
    (last === undefined || last > now || now - last >= hours * HOUR_MS)
  );
}

async function inspect(
  dir: FileHandle,
  active: ActiveSession,
  now: number,
  days: number,
): Promise<Preview> {
  const cutoff = now - days * DAY_MS;
  const uid = process.getuid?.();
  const entries = await opendir(`/proc/self/fd/${dir.fd}`);
  let scanned = 0,
    candidates = 0;
  for await (const entry of entries) {
    if (++scanned > MAX_ENTRIES) return { candidates, truncated: true };
    if (!entry.isFile()) continue;
    const match = NATIVE_SESSION.exec(entry.name);
    if (!match || match[1] === active.id || entry.name === active.filename)
      continue;
    const file = await lstat(anchored(dir, entry.name)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    if (
      file?.isFile() &&
      file.uid === uid &&
      !(file.mode & 0o022) &&
      file.nlink === 1 &&
      file.size > 0 &&
      file.mtimeMs <= cutoff
    )
      candidates++;
  }
  return { candidates, truncated: false };
}

async function lastPreview(dir: FileHandle): Promise<number | undefined> {
  const raw = await readOperatorFile(dir, MARKER, 16, true, true);
  if (raw === undefined) return undefined;
  const time = Number(raw);
  // The file has already passed ownership, link and size checks. A damaged
  // timestamp is a cache miss, not a reason to disable startup previews.
  return Number.isSafeInteger(time) && time > 0 && String(time) === raw
    ? time
    : undefined;
}

async function recordPreview(dir: FileHandle, now: number): Promise<void> {
  const temp = anchored(dir, ".retention-" + randomUUID());
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(String(now));
    } finally {
      await file.close();
    }
    await rename(temp, anchored(dir, MARKER));
  } finally {
    await unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

/** Read only transcript metadata. Only a startup preview records its check time. */
export function previewRetention(
  home: string,
  active: ActiveSession,
  policy: SessionRetentionPreferences,
  now: number,
  startupIsCurrent?: () => boolean,
): Promise<Preview | undefined> {
  if (startupIsCurrent && !policy.startup_check_hours)
    return Promise.resolve(undefined);
  return withOperatorDirectory(home, DIRECTORY, true, async (dir) => {
    if (((await dir.stat()).mode & 0o777) !== 0o700)
      throw new Error("Session directory must be private.");
    if (
      startupIsCurrent &&
      !startupPreviewDue(
        now,
        await lastPreview(dir),
        policy.startup_check_hours,
      )
    )
      return;
    const preview = await inspect(dir, active, now, policy.archive_after_days);
    if (startupIsCurrent) {
      if (!startupIsCurrent()) return;
      await recordPreview(dir, now);
    }
    return preview;
  });
}
