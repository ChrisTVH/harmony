import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip } from "node:zlib";
import { anchored } from "../../agents/operator-files.ts";
import type { RetentionActive } from "./archive.ts";
import {
  ARCHIVED,
  decodeTranscriptHeader,
  fileSink,
  hasLiveSessionReference,
  identity,
  MAX_BYTES,
  NAME,
  names,
  OPEN_FLAGS,
  privateRegular,
  removeIfUnchanged,
  restorableSessionHeader,
  sameCopy,
  SessionFormatError,
  SessionSizeError,
  SESSION_ID_INPUT,
  statOptional,
  transcriptChunks,
  transcriptHeader,
  withDirectories,
  type RetentionFile,
} from "./files.ts";

import { readPatchSnapshot, restorePatchSnapshot } from "./patch-snapshots.ts";
import {
  HEADER_PREFIX_BYTES,
  MAX_ARCHIVE_BYTES,
  SnapshotArchiveReader,
  transcriptPrefix,
} from "./snapshot-archive.ts";

const MAX_CHOICES = 16;

export type RestoreResult =
  | "restored"
  | "conflict"
  | "changed"
  | "invalid"
  | "restore-unconfirmed"
  | "archive-unconfirmed";

function archiveSource(name: string): string | undefined {
  const source = name.length <= 255 ? ARCHIVED.exec(name)?.[2] : undefined;
  return source && NAME.test(source) ? source : undefined;
}

export function validArchiveName(name: string): boolean {
  return archiveSource(name) !== undefined;
}

async function restoreCandidate(
  dir: FileHandle,
  name: string,
): Promise<RetentionFile | undefined> {
  const source = archiveSource(name);
  if (!source) return;
  const info = await statOptional(anchored(dir, name));
  if (
    !info ||
    !privateRegular(info) ||
    (info.mode & 0o777n) !== 0o600n ||
    info.size > BigInt(MAX_ARCHIVE_BYTES)
  )
    return;
  return { name, source, identity: identity(info) };
}

/** Resolve an exact ID only. Ambiguous or unsafe archive copies are not selectable. */
export async function findRestoreCandidateById(
  home: string,
  id: string,
): Promise<RetentionFile | undefined> {
  return withDirectories(home, false, async (_root, archive) => {
    if (!archive) return null;
    const matches = (await names(archive, ".gz")).filter((name) => {
      const source = archiveSource(name);
      return source !== undefined && NAME.exec(source)?.[1] === id;
    });
    return matches.length === 1 && matches[0]
      ? ((await restoreCandidate(archive, matches[0])) ?? null)
      : null;
  }).then((item) => item ?? undefined);
}

/** Autocomplete reads a bounded gzip prefix, never the transcript, and
 * caches header identity for this dashboard. Restore must still verify all bytes. */
export function createRestoreSuggestions(home: string) {
  const cached = new Map<
    string,
    Promise<ReturnType<typeof decodeTranscriptHeader> | undefined>
  >();
  return async (
    cwd: string,
    prefix: string,
    active: RetentionActive,
  ): Promise<string[]> => {
    if (prefix && !SESSION_ID_INPUT.test(prefix)) return [];
    return withDirectories(home, false, async (root, archive) => {
      if (!archive) return [];
      const live = new Set(
        (await names(root, ".jsonl")).map((name) => NAME.exec(name)?.[1]),
      );
      const copies = new Map<string, string | null>();
      for (const name of (await names(archive, ".gz")).reverse()) {
        const id = NAME.exec(archiveSource(name) ?? "")?.[1];
        if (!id || id === active.id || !id.startsWith(prefix) || live.has(id))
          continue;
        copies.set(id, copies.has(id) ? null : name);
      }
      const ids: string[] = [];
      let checked = 0;
      for (const [id, name] of copies) {
        if (!name) continue;
        if (++checked > 32 || ids.length >= MAX_CHOICES) break;
        const item = await restoreCandidate(archive, name);
        if (!item) continue;
        let found = cached.get(item.identity);
        if (!found) {
          if (cached.size >= 128) cached.delete(cached.keys().next().value!);
          found = archivedHeader(archive, item).catch(() => undefined);
          cached.set(item.identity, found);
        }
        const metadata = await found;
        if (metadata && restorableSessionHeader(metadata, item.source, cwd))
          ids.push(id);
      }
      return ids;
    });
  };
}

async function archivedHeader(
  dir: FileHandle,
  item: RetentionFile,
): Promise<ReturnType<typeof decodeTranscriptHeader>> {
  const file = await open(anchored(dir, item.name), OPEN_FLAGS);
  try {
    if (identity(await file.stat({ bigint: true })) !== item.identity)
      throw new Error("Archive changed.");
    const compressed = Buffer.alloc(64 * 1024);
    const { bytesRead } = await file.read(compressed, 0, compressed.length, 0);
    const gunzip = createGunzip({
      chunkSize: 8192,
      finishFlush: constants.Z_SYNC_FLUSH,
    });
    const stream = Readable.from([compressed.subarray(0, bytesRead)]);
    try {
      const pieces: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of stream.pipe(gunzip) as AsyncIterable<Buffer>) {
        const prefix = chunk.subarray(0, HEADER_PREFIX_BYTES - bytes);
        bytes += prefix.length;
        pieces.push(prefix);
        const transcript = transcriptPrefix(Buffer.concat(pieces, bytes));
        if (
          transcript &&
          identity(await file.stat({ bigint: true })) === item.identity
        )
          return decodeTranscriptHeader(transcript);
        if (bytes === HEADER_PREFIX_BYTES) break;
      }
      throw new SessionFormatError("Unverified archive header.");
    } finally {
      stream.destroy();
      gunzip.destroy();
    }
  } finally {
    await file.close();
  }
}

/** An operator picker can restrict suggestions to verified headers for its project. */
export async function listRestoreCandidates(
  home: string,
  exact?: string,
  scope?: { cwd: string; current: () => boolean },
): Promise<{ entries: RetentionFile[]; more: boolean }> {
  return withDirectories(home, false, async (_root, archive) => {
    const entries: RetentionFile[] = [];
    if (!archive) return { entries, more: false };
    const possible =
      exact === undefined ? (await names(archive, ".gz")).reverse() : [exact];
    let checked = 0;
    for (const name of possible) {
      if (scope && !scope.current()) return { entries: [], more: false };
      const item = await restoreCandidate(archive, name);
      if (!item) continue;
      if (entries.length >= MAX_CHOICES || (scope && ++checked > 32))
        return { entries, more: true };
      if (scope) {
        const header = await archivedHeader(archive, item).catch(
          () => undefined,
        );
        if (!header || !restorableSessionHeader(header, item.source, scope.cwd))
          continue;
      }
      entries.push(item);
    }
    return { entries, more: false };
  });
}

async function conflicts(
  root: FileHandle,
  item: RetentionFile,
  active: RetentionActive,
  id: string,
): Promise<boolean> {
  if (
    active.id === id ||
    active.filename === item.source ||
    (await statOptional(anchored(root, item.source)))
  )
    return true;
  return hasLiveSessionReference(root, id);
}

/** Call with the same exclusive launcher guard used for archive/purge. */
export async function restoreSession(
  home: string,
  item: RetentionFile,
  active: RetentionActive,
  current: () => boolean,
  expectedCwd?: string,
): Promise<RestoreResult> {
  return withDirectories(home, false, async (root, archive) => {
    if (!archive || !current()) return "changed";
    const selected = await restoreCandidate(archive, item.name);
    if (
      !selected ||
      selected.identity !== item.identity ||
      selected.source !== item.source
    )
      return "changed";
    const id = NAME.exec(selected.source)?.[1];
    if (!id || (await conflicts(root, selected, active, id))) return "conflict";
    if (expectedCwd !== undefined) {
      const copies = (await names(archive, ".gz")).filter(
        (name) => NAME.exec(archiveSource(name) ?? "")?.[1] === id,
      );
      if (copies.length !== 1 || copies[0] !== selected.name) return "conflict";
    }
    if (!current()) return "changed";
    const source = await open(anchored(archive, selected.name), OPEN_FLAGS);
    try {
      if (identity(await source.stat({ bigint: true })) !== selected.identity)
        return "changed";
      const temp = anchored(root, ".restore-" + randomUUID());
      const dest = await open(temp, "wx+", 0o600);
      let bytes = 0;
      const unpacked = createHash("sha256");
      const decoder = new SnapshotArchiveReader();
      try {
        let snapshot: Buffer | undefined;
        try {
          await pipeline(
            Readable.from(transcriptChunks(source, MAX_ARCHIVE_BYTES)),
            createGunzip(),
            new Transform({
              transform(chunk: Buffer, _encoding, callback) {
                if (!current())
                  return callback(new Error("Restore cancelled."));
                try {
                  const transcript = decoder.feed(chunk);
                  bytes += transcript.length;
                  unpacked.update(transcript);
                  callback(null, transcript);
                } catch (error) {
                  callback(error as Error);
                }
              },
            }),
            fileSink(dest),
          );
          snapshot = decoder.finish();
          const metadata = await transcriptHeader(dest);
          if (!restorableSessionHeader(metadata, selected.source, expectedCwd))
            return "invalid";
        } catch (error) {
          if (!current()) return "changed";
          const code = (error as NodeJS.ErrnoException).code;
          if (
            error instanceof SessionSizeError ||
            error instanceof SessionFormatError ||
            code?.startsWith("Z_")
          )
            return "invalid";
          throw error; // A disk or file-handle failure is not evidence of corruption.
        }

        await dest.sync();
        const ready = await dest.stat({ bigint: true });
        if (ready.size !== BigInt(bytes)) return "changed";
        const saved = createHash("sha256");
        for await (const chunk of transcriptChunks(dest, MAX_BYTES)) {
          if (!current()) return "changed";
          saved.update(chunk);
        }
        if (
          !saved.digest().equals(unpacked.digest()) ||
          identity(await dest.stat({ bigint: true })) !== identity(ready)
        )
          return "changed";
        if (await conflicts(root, selected, active, id)) return "conflict";
        const archiveUnchanged = () => {
          const info = lstatSync(anchored(archive, selected.name), {
            bigint: true,
            throwIfNoEntry: false,
          });
          return current() && !!info && identity(info) === selected.identity;
        };
        if (!archiveUnchanged()) return "changed";
        if (!(await restorePatchSnapshot(root, id, snapshot, archiveUnchanged)))
          return current() ? "conflict" : "changed";
        if (await conflicts(root, selected, active, id)) return "conflict";
        const output = anchored(root, selected.source);
        const staged = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
        const original = lstatSync(anchored(archive, selected.name), {
          bigint: true,
          throwIfNoEntry: false,
        });
        if (
          !current() ||
          !staged ||
          !privateRegular(staged) ||
          identity(staged) !== identity(ready) ||
          !original ||
          identity(original) !== selected.identity
        )
          return "changed";
        try {
          await link(temp, output);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            return "conflict";
          throw error;
        }
        try {
          await unlink(temp);
          await root.sync(); // Keep the gzip until the restored JSONL is durable.
          const published = lstatSync(output, {
            bigint: true,
            throwIfNoEntry: false,
          });
          if (
            !published ||
            !privateRegular(published) ||
            !sameCopy(published, ready)
          )
            return "restore-unconfirmed";
        } catch {
          return "restore-unconfirmed";
        }
        try {
          const journal = await readPatchSnapshot(root, id);
          if (
            (snapshot
              ? journal?.bytes.equals(snapshot) !== true
              : journal !== undefined) ||
            !removeIfUnchanged(archive, selected, current)
          )
            return "archive-unconfirmed";
          await archive.sync();
          return "restored";
        } catch {
          return "archive-unconfirmed";
        }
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
  });
}
