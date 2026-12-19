import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import {
  lstat,
  link,
  open,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform, Writable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { anchored, readOperatorFile } from "../../agents/operator-files.ts";
import type { SessionRetentionPreferences } from "../../preferences/schema.ts";
import {
  ARCHIVED,
  fileSink,
  hasLiveSessionReference,
  header,
  identity,
  MAX_ARCHIVE_SOURCE_NAME,
  MAX_BYTES,
  NAME,
  names,
  OPEN_FLAGS,
  privateRegular,
  removeIfUnchanged,
  restorableSessionHeader,
  sameCopy,
  statOptional,
  transcriptChunks,
  transcriptHeader,
  withDirectories,
  type RetentionFile,
} from "./files.ts";

import { removeSessionAuxiliaryState } from "./auxiliary.ts";
import {
  hasFamilySnapshotReference,
  readPatchSnapshot,
  removePatchSnapshot,
} from "./patch-snapshots.ts";
import { snapshotArchiveChunks } from "./snapshot-archive.ts";

const DAY = 86_400_000;
const MAX_ACTIONS = 16;
const MAX_FAMILY_CANDIDATES = 8;
const MAX_LINK_SCAN_BYTES = 256 * 1024 * 1024;
const SECONDARY = "harmony-secondary-session";
const CURSOR = ".retention-scan";
const MAX_LINE_BYTES = 1024 * 1024;

async function scanCursor(root: FileHandle): Promise<string | undefined> {
  const text = await readOperatorFile(root, CURSOR, 255, true, true);
  return text && NAME.test(text) ? text : undefined;
}

async function recordCursor(
  root: FileHandle,
  after: string | undefined,
): Promise<void> {
  if (after === (await scanCursor(root))) return;
  if (after === undefined) {
    await unlink(anchored(root, CURSOR));
    await root.sync();
    return;
  }
  const path = anchored(root, ".retention-cursor-" + randomUUID());
  const file = await open(path, "wx", 0o600);
  try {
    try {
      await file.writeFile(after);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(path, anchored(root, CURSOR));
    await root.sync();
  } finally {
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export interface RetentionPlan {
  archive: RetentionFile[];
  purge: RetentionFile[];
  familyCandidates: string[];
  more: boolean;
  protected: number;
  after?: string;
  next?: string;
  scanBytes: number;
}
export interface RetentionActive {
  id: string;
  filename: string;
}
export interface CleanupResult {
  archived: number;
  deleted: number;
  skipped: number;
  stopped: boolean;
  auxiliaryPending?: number;
  scanPending?: boolean;
}

async function inspect(
  root: FileHandle,
  archived: FileHandle | undefined,
  active: RetentionActive,
  policy: SessionRetentionPreferences,
  now: number,
  after: string | undefined,
  scanBytes: number,
): Promise<RetentionPlan> {
  const files = await names(root, ".jsonl");
  const present = new Set(files);
  const linked = new Set<string>();
  const old: Array<{ item: RetentionFile; size: number }> = [];
  let protectedCount = 0;
  let incomplete = false;
  for (const name of files) {
    const info = await statOptional(anchored(root, name));
    if (!info) continue;
    if (!privateRegular(info)) {
      if (info.isFile() || info.isSymbolicLink()) incomplete = true;
      continue;
    }
    try {
      const metadata = await header(root, name, info);
      if (metadata.parent) {
        linked.add(name);
        linked.add(basename(metadata.parent));
      }
      if (
        name === active.filename ||
        metadata.id === active.id ||
        NAME.exec(name)?.[1] !== metadata.id ||
        Number(info.mtimeMs) > now - policy.archive_after_days * DAY
      )
        continue;
      if (
        info.size > BigInt(MAX_BYTES) ||
        name.length > MAX_ARCHIVE_SOURCE_NAME ||
        !restorableSessionHeader(metadata, name)
      ) {
        protectedCount++;
        continue;
      }
      old.push({
        item: { name, source: name, identity: identity(info) },
        size: Number(info.size),
      });
    } catch {
      incomplete = true;
    }
  }
  const purge: RetentionFile[] = [];
  const copies = new Set<string>();
  if (archived) {
    for (const name of await names(archived, ".gz")) {
      const match = ARCHIVED.exec(name);
      const source = match?.[2];
      if (!source || !NAME.test(source)) continue;
      copies.add(source);
      if (
        present.has(source) ||
        linked.has(source) ||
        source === active.filename ||
        NAME.exec(source)?.[1] === active.id ||
        Number(match?.[1]) > now - policy.delete_after_days * DAY
      )
        continue;
      const info = await statOptional(anchored(archived, name));
      if (info && privateRegular(info) && (info.mode & 0o777n) === 0o600n) {
        purge.push({ name, source, identity: identity(info) });
      }
    }
  }
  if (incomplete) throw new Error("Session references could not be verified.");
  const archive: RetentionFile[] = [];
  const familyCandidates: string[] = [];
  let more = purge.length > MAX_ACTIONS;
  let scannedBytes = 0;
  let last: string | undefined;
  let next: string | undefined;
  for (const { item, size } of old) {
    if (after !== undefined && item.name <= after) continue;
    if (linked.has(item.name) || copies.has(item.name)) {
      protectedCount++;
      continue;
    }
    if (
      archive.length >= MAX_ACTIONS ||
      familyCandidates.length >= MAX_FAMILY_CANDIDATES ||
      (scannedBytes > 0 && scannedBytes + size > scanBytes)
    ) {
      more = true;
      next = last;
      break;
    }
    last = item.name;
    scannedBytes += size;
    if (await usesReusableSecondary(root, item, size)) {
      protectedCount++;
      familyCandidates.push(NAME.exec(item.name)![1]!);
      continue;
    }
    archive.push(item);
  }
  return {
    archive,
    purge: purge.slice(0, MAX_ACTIONS),
    familyCandidates,
    more,
    protected: protectedCount,
    after,
    next,
    scanBytes,
  };
}

/** Use the private scan cursor only when the caller holds the exclusive retention guard. */
export function planRetention(
  home: string,
  active: RetentionActive,
  policy: SessionRetentionPreferences,
  now: number,
  scanBytes = MAX_LINK_SCAN_BYTES,
): Promise<RetentionPlan> {
  return withDirectories(home, false, async (root, archived) =>
    inspect(
      root,
      archived,
      active,
      policy,
      now,
      await scanCursor(root),
      Math.max(1, Math.min(MAX_LINK_SCAN_BYTES, scanBytes)),
    ),
  );
}

export async function advanceEmptyRetentionScan(
  home: string,
  plan: RetentionPlan,
  current: () => boolean,
): Promise<void> {
  if (
    plan.archive.length ||
    plan.purge.length ||
    plan.after === plan.next ||
    !current()
  )
    return;
  await withDirectories(home, false, async (root) => {
    if ((await scanCursor(root)) === plan.after && current())
      await recordCursor(root, plan.next);
    return null;
  });
}

function secondaryRecord(bytes: Buffer): boolean {
  if (!bytes.length) return false;
  try {
    const entry: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    return (
      entry !== null &&
      typeof entry === "object" &&
      "type" in entry &&
      entry.type === "custom" &&
      "customType" in entry &&
      entry.customType === SECONDARY
    );
  } catch {
    // Preserve ambiguous older/corrupt entries mentioning a secondary,
    // without treating ordinary, valid message text as linkage.
    return bytes.includes(SECONDARY);
  }
}

export async function usesReusableSecondary(
  root: FileHandle,
  item: RetentionFile,
  size: number,
): Promise<boolean> {
  const source = await open(anchored(root, item.name), OPEN_FLAGS);
  try {
    if (identity(await source.stat({ bigint: true })) !== item.identity)
      throw new Error("Session changed during scan.");
    let count = 0,
      pendingBytes = 0;
    let pending: Buffer[] = [];
    for await (const chunk of transcriptChunks(source, MAX_BYTES)) {
      count += chunk.length;
      if (count > size) throw new Error("Session grew during scan.");
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(10, start);
        const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
        pendingBytes += piece.length;
        if (pendingBytes > MAX_LINE_BYTES) return true; // Unverified entry: keep the session.
        pending.push(piece);
        if (end === -1) break;
        if (secondaryRecord(Buffer.concat(pending, pendingBytes))) return true;
        pending = [];
        pendingBytes = 0;
        start = end + 1;
      }
    }
    if (
      count !== size ||
      identity(await source.stat({ bigint: true })) !== item.identity
    )
      throw new Error("Session changed during scan.");
    return (
      pendingBytes > 0 && secondaryRecord(Buffer.concat(pending, pendingBytes))
    );
  } finally {
    await source.close();
  }
}

/** Caller holds the exclusive writer guard and revalidates the reviewed candidate. */
export async function archiveOne(
  root: FileHandle,
  archive: FileHandle,
  item: RetentionFile,
  current: () => boolean,
): Promise<boolean> {
  const source = await open(anchored(root, item.name), OPEN_FLAGS);
  try {
    if (
      identity(await source.stat({ bigint: true })) !== item.identity ||
      !current()
    )
      return false;
    const info = await transcriptHeader(source);
    if (
      item.name.length > MAX_ARCHIVE_SOURCE_NAME ||
      !restorableSessionHeader(info, item.name) ||
      !current()
    )
      return false;
    const length = Number((await source.stat({ bigint: true })).size);
    if (!Number.isSafeInteger(length) || length < 1 || length > MAX_BYTES)
      return false;
    const snapshot = await readPatchSnapshot(root, info.id);
    if (
      snapshot &&
      ((await hasLiveSessionReference(root, info.id, item.name)) ||
        (await names(archive, ".gz")).some(
          (name) => NAME.exec(ARCHIVED.exec(name)?.[2] ?? "")?.[1] === info.id,
        ) ||
        (await hasFamilySnapshotReference(root, info.id)))
    ) {
      return false;
    }
    const temp = anchored(archive, ".archive-" + randomUUID());
    const dest = await open(temp, "wx+", 0o600);
    const digest = createHash("sha256");
    let inputBytes = 0;
    try {
      await pipeline(
        Readable.from(snapshotArchiveChunks(source, length, snapshot)),
        new Transform({
          transform(chunk: Buffer, _encoding, cb) {
            inputBytes += chunk.length;
            digest.update(chunk);
            cb(null, chunk);
          },
        }),
        createGzip(),
        fileSink(dest),
      );
      if (
        identity(await source.stat({ bigint: true })) !== item.identity ||
        !current()
      )
        return false;
      await dest.sync();
      const verified = await dest.stat({ bigint: true });
      const recovered = createHash("sha256");
      let outputBytes = 0;
      await pipeline(
        Readable.from(transcriptChunks(dest)),
        createGunzip(),
        new Writable({
          write(chunk: Buffer, _encoding, cb) {
            outputBytes += chunk.length;
            if (outputBytes > inputBytes)
              return cb(
                new Error("Archive verification exceeded source length."),
              );
            recovered.update(chunk);
            cb();
          },
        }),
      );
      if (
        outputBytes !== inputBytes ||
        !recovered.digest().equals(digest.digest())
      )
        throw new Error("Archive verification failed.");
      const staged = await lstat(temp, { bigint: true });
      if (
        (snapshot &&
          (await hasLiveSessionReference(root, info.id, item.name))) ||
        (await readPatchSnapshot(root, info.id))?.identity !==
          snapshot?.identity ||
        !current() ||
        !privateRegular(staged) ||
        identity(staged) !== identity(verified)
      )
        return false;
      const name =
        String(Date.now()).padStart(13, "0") + "_" + item.name + ".gz";
      const path = anchored(archive, name);
      await link(temp, path); // Publish without replacing an existing archive.
      await unlink(temp);
      await archive.sync(); // Never remove the original before the compressed copy is durable.
      const published = lstatSync(path, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (
        !published ||
        !privateRegular(published) ||
        !sameCopy(published, verified) ||
        (await readPatchSnapshot(root, info.id))?.identity !==
          snapshot?.identity ||
        !removeIfUnchanged(root, item, current)
      )
        return false;
      await root.sync();
      // At this point the archive is recoverable as a unit. An interrupted
      // shadow cleanup leaves the identical journal available for restore.
      const archiveUnchanged = () => {
        const check = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        return current() && !!check && sameCopy(check, verified);
      };
      if (
        snapshot &&
        ((await hasLiveSessionReference(root, info.id)) ||
          !(await removePatchSnapshot(
            root,
            info.id,
            snapshot,
            archiveUnchanged,
          )))
      )
        return false;
      return true;
    } finally {
      try {
        const leftover = await statOptional(temp);
        const original = await dest.stat({ bigint: true });
        if (leftover?.ino === original.ino && leftover.dev === original.dev)
          await unlink(temp);
      } finally {
        await dest.close();
      }
    }
  } finally {
    await source.close();
  }
}

export async function applyRetention(
  home: string,
  active: RetentionActive,
  policy: SessionRetentionPreferences,
  now: number,
  approved: RetentionPlan,
  current: () => boolean,
): Promise<CleanupResult> {
  const counts: CleanupResult = {
    archived: 0,
    deleted: 0,
    skipped: 0,
    stopped: false,
  };
  if (!current() || (!approved.archive.length && !approved.purge.length))
    return counts;
  return withDirectories(
    home,
    approved.archive.length > 0,
    async (root, archived) => {
      const live = await inspect(
        root,
        archived,
        active,
        policy,
        now,
        await scanCursor(root),
        approved.scanBytes,
      );
      if (
        !archived ||
        !current() ||
        JSON.stringify(live) !== JSON.stringify(approved)
      )
        return { ...counts, stopped: true };
      for (const item of approved.purge) {
        if (!current()) return { ...counts, stopped: true };
        try {
          if (
            !(await statOptional(anchored(root, item.source))) &&
            removeIfUnchanged(archived, item, current)
          ) {
            counts.deleted++;
            await archived.sync();
            const sessionId = NAME.exec(item.source)?.[1];
            if (sessionId) {
              try {
                // Another archive may still be restorable as this exact session.
                const recoverable = (await names(archived, ".gz")).some(
                  (name) =>
                    NAME.exec(ARCHIVED.exec(name)?.[2] ?? "")?.[1] ===
                    sessionId,
                );
                if (!recoverable)
                  await removeSessionAuxiliaryState(
                    home,
                    sessionId,
                    item.source,
                  );
              } catch {
                counts.auxiliaryPending = (counts.auxiliaryPending ?? 0) + 1;
              }
            }
          } else counts.skipped++;
        } catch {
          counts.skipped++;
        }
      }
      for (const item of approved.archive) {
        if (!current()) return { ...counts, stopped: true };
        try {
          if (await archiveOne(root, archived, item, current))
            counts.archived++;
          else counts.skipped++;
        } catch {
          counts.skipped++;
        }
      }
      if (current() && approved.next !== approved.after) {
        try {
          await recordCursor(root, approved.next);
        } catch {
          counts.scanPending = true;
        }
      }
      return counts;
    },
  );
}
