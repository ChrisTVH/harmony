import { constants, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, opendir, type FileHandle } from "node:fs/promises";
import { Writable } from "node:stream";
import { isAbsolute } from "node:path";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import { SESSION_DIRECTORY } from "./lock.ts";

const MAX_ENTRIES = 2048;
export const MAX_BYTES = 128 * 1024 * 1024;
export const MAX_ARCHIVE_SOURCE_NAME = 255 - "0000000000000_.gz".length;
export const SESSION_ID_INPUT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,219}$/u;
export const NAME =
  /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\.jsonl(?![\s\S])/u;
export const ARCHIVED = /^([1-9]\d{12})_(.+\.jsonl)\.gz(?![\s\S])/u;
export const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface RetentionFile {
  name: string;
  source: string;
  identity: string;
}

export class SessionFormatError extends Error {}
export class SessionSizeError extends Error {}

export function identity(info: BigIntStats): string {
  return [
    info.dev,
    info.ino,
    info.size,
    info.mtimeNs,
    info.ctimeNs,
    info.nlink,
    info.mode,
    info.uid,
  ].join(":");
}

export function privateRegular(info: BigIntStats): boolean {
  return (
    info.isFile() &&
    Number(info.uid) === process.getuid?.() &&
    info.nlink === 1n &&
    (info.mode & 0o022n) === 0n &&
    info.size > 0n
  );
}

export function privateDirectory(info: BigIntStats): void {
  if (
    Number(info.uid) !== process.getuid?.() ||
    (info.mode & 0o777n) !== 0o700n
  )
    throw new Error("Session retention requires a private directory.");
}

export async function names(
  dir: FileHandle,
  suffix: string,
  limit = MAX_ENTRIES,
): Promise<string[]> {
  const entries = await opendir("/proc/self/fd/" + dir.fd);
  const result: string[] = [];
  let count = 0;
  for await (const entry of entries) {
    if (++count > limit)
      throw new Error("Session directory exceeds the safe scan limit.");
    if (entry.name.endsWith(suffix)) result.push(entry.name);
  }
  return result.sort();
}

export async function statOptional(
  path: string,
): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function transcriptHeader(
  file: FileHandle,
): Promise<{ id: string; parent?: string; version: unknown; cwd: unknown }> {
  const buf = Buffer.alloc(8192);
  const { bytesRead } = await file.read(buf, 0, buf.length, 0);
  return decodeTranscriptHeader(buf.subarray(0, bytesRead));
}

export function decodeTranscriptHeader(prefix: Buffer): {
  id: string;
  parent?: string;
  version: unknown;
  cwd: unknown;
} {
  const end = prefix.indexOf(10);
  if (end < 0) throw new SessionFormatError("Unreadable session header.");
  let data: {
    type?: unknown;
    id?: unknown;
    parentSession?: unknown;
    version?: unknown;
    cwd?: unknown;
  } | null;
  try {
    data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(prefix.subarray(0, end)),
    );
  } catch {
    throw new SessionFormatError("Invalid session header encoding.");
  }
  if (
    data?.type !== "session" ||
    typeof data.id !== "string" ||
    (data.parentSession !== undefined && typeof data.parentSession !== "string")
  )
    throw new SessionFormatError("Invalid session header.");
  return {
    id: data.id,
    parent: data.parentSession,
    version: data.version,
    cwd: data.cwd,
  };
}

/** Archives must meet the same metadata contract on publication and restore. */
export function restorableSessionHeader(
  data: Awaited<ReturnType<typeof transcriptHeader>>,
  source: string,
  expectedCwd?: string,
): boolean {
  return (
    NAME.exec(source)?.[1] === data.id &&
    data.parent === undefined &&
    typeof data.version === "number" &&
    Number.isInteger(data.version) &&
    data.version >= 1 &&
    data.version <= 3 &&
    typeof data.cwd === "string" &&
    isAbsolute(data.cwd) &&
    (expectedCwd === undefined || data.cwd === expectedCwd)
  );
}

export async function header(
  dir: FileHandle,
  name: string,
  expected: BigIntStats,
): Promise<Awaited<ReturnType<typeof transcriptHeader>>> {
  const file = await open(anchored(dir, name), OPEN_FLAGS);
  try {
    if (identity(await file.stat({ bigint: true })) !== identity(expected))
      throw new Error("Session changed during scan.");
    return await transcriptHeader(file);
  } finally {
    await file.close();
  }
}

/** Native Pi may resume a transcript whose filename does not contain its header ID. */
export async function hasLiveSessionReference(
  root: FileHandle,
  id: string,
  except?: string,
): Promise<boolean> {
  for (const name of await names(root, ".jsonl")) {
    if (name === except) continue;
    if (NAME.exec(name)?.[1] === id) return true;
    const entry = await statOptional(anchored(root, name));
    if (!entry) continue;
    if (!privateRegular(entry)) {
      if (entry.isFile() || entry.isSymbolicLink())
        throw new Error("Session references could not be verified.");
      continue;
    }
    if ((await header(root, name, entry)).id === id) return true;
  }
  return false;
}

export async function withDirectories<T>(
  home: string,
  create: boolean,
  use: (root: FileHandle, archived?: FileHandle) => Promise<T>,
): Promise<T> {
  const result = await withOperatorDirectory(
    home,
    SESSION_DIRECTORY,
    false,
    async (root) => {
      privateDirectory(await root.stat({ bigint: true }));
      const path = anchored(root, "archived");
      if (create) {
        try {
          await mkdir(path, { mode: 0o700 });
          await root.sync();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      let archive: FileHandle;
      try {
        archive = await open(path, OPEN_FLAGS | constants.O_DIRECTORY);
      } catch (error) {
        if (!create && (error as NodeJS.ErrnoException).code === "ENOENT")
          return use(root);
        throw error;
      }
      try {
        privateDirectory(await archive.stat({ bigint: true }));
        return await use(root, archive);
      } finally {
        await archive.close();
      }
    },
  );
  if (result === undefined) throw new Error("Session directory unavailable.");
  return result;
}

export function removeIfUnchanged(
  dir: FileHandle,
  item: RetentionFile,
  current: () => boolean,
): boolean {
  const path = anchored(dir, item.name);
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info || identity(info) !== item.identity || !current()) return false;
  unlinkSync(path);
  return true;
}

export async function* transcriptChunks(
  file: FileHandle,
  limit = Infinity,
): AsyncGenerator<Buffer> {
  let offset = 0;
  while (true) {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    if (offset > limit)
      throw new SessionSizeError("Session stream exceeds its byte limit.");
    yield buffer.subarray(0, bytesRead);
  }
}

export function fileSink(file: FileHandle): Writable {
  let offset = 0;
  return new Writable({
    write(chunk: Buffer, _encoding, cb) {
      async function writeAll(): Promise<void> {
        for (let written = 0; written < chunk.length;) {
          const { bytesWritten } = await file.write(
            chunk,
            written,
            chunk.length - written,
            offset,
          );
          if (!bytesWritten) throw new Error("Short session file write.");
          written += bytesWritten;
          offset += bytesWritten;
        }
      }
      void writeAll().then(() => cb(), cb);
    },
  });
}

export function sameCopy(a: BigIntStats, b: BigIntStats): boolean {
  // Publication changes ctime and link count, not the inode or file contents.
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.uid === b.uid &&
    a.mode === b.mode
  );
}
