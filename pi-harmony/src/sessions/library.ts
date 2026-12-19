import { createHash, randomUUID } from "node:crypto";
import { lstatSync, renameSync } from "node:fs";
import { open, opendir, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { Readable } from "node:stream";
import { constants, createGunzip } from "node:zlib";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  anchored,
  readOperatorFile,
  withOperatorDirectory,
} from "../agents/operator-files.ts";
import {
  ARCHIVED,
  decodeTranscriptHeader,
  identity,
  MAX_BYTES,
  NAME,
  names,
  OPEN_FLAGS,
  privateDirectory,
  privateRegular,
  statOptional,
  type RetentionFile,
} from "./retention/files.ts";
import { familyParentFromPrefix } from "./families/bundle.ts";
import { SESSION_DIRECTORY } from "./retention/lock.ts";
import {
  archiveTranscriptPrefix,
  MAX_ARCHIVE_BYTES,
  SNAPSHOT_FRAME_LIMIT,
} from "./retention/snapshot-archive.ts";

const OPEN_DIRECTORY = [...SESSION_DIRECTORY, ".library"];
const PREFIX_LIMIT = 64 * 1024;
const ARCHIVED_COMPRESSED_LIMIT = 64 * 1024;
const PRUNE_BATCH = 64;
const METADATA_LIMIT = 1024;
const SIDECAR = /^(?:open|title)-([0-9a-f]{64})\.json(?![\s\S])/u;
const FAMILY_ARCHIVE =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,219})\.family\.gz(?![\s\S])/u;

export interface LibrarySession extends RetentionFile {
  id: string;
  cwd: string;
  archived: boolean;
  title?: string;
  lastOpened?: number;
  parent?: string;
}

type SessionManager = Pick<
  ExtensionContext["sessionManager"],
  | "getSessionId"
  | "getSessionFile"
  | "getSessionDir"
  | "getCwd"
  | "getSessionName"
  | "getHeader"
>;

interface ScannedSession extends LibrarySession {
  prefixTitle?: string;
  exactTitle?: boolean;
}

interface SessionOpenInfo {
  lastOpened: number;
  cwdKey: string;
}

const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
function safeCwd(cwd: unknown): cwd is string {
  return (
    typeof cwd === "string" &&
    isAbsolute(cwd) &&
    cwd === normalize(cwd) &&
    !unsafe.test(cwd) &&
    Buffer.byteLength(cwd) <= 4096
  );
}

function safeTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return (
    Array.from(
      value
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
      .slice(0, 100)
      .join("") || undefined
  );
}

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const openKey = (source: string) => "open-" + digest(source) + ".json";
const titleKey = (source: string) => "title-" + digest(source) + ".json";

async function openInfo(
  dir: FileHandle,
  item: LibrarySession,
): Promise<number | undefined> {
  try {
    const raw = await readOperatorFile(
      dir,
      openKey(item.source),
      METADATA_LIMIT,
      true,
      true,
    );
    if (!raw) return;
    const data = JSON.parse(raw) as Partial<SessionOpenInfo>;
    if (
      data?.cwdKey === digest(item.cwd) &&
      Number.isSafeInteger(data.lastOpened) &&
      data.lastOpened! > 0 &&
      data.lastOpened! <= 8.64e15
    )
      return data.lastOpened;
  } catch {
    /* Missing, corrupted or untrusted metadata is not evidence of a prior open. */
  }
}

async function titleInfo(
  dir: FileHandle,
  item: LibrarySession,
): Promise<{ title?: string } | undefined> {
  try {
    const raw = await readOperatorFile(
      dir,
      titleKey(item.source),
      METADATA_LIMIT,
      true,
      true,
    );
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data?.cwdKey !== digest(item.cwd)) return;
    if (data.title === null) return {}; // Explicit native clear; don't resurrect the old prefix.
    const title = safeTitle(data.title);
    if (title) return { title };
  } catch {
    /* Ignore untrusted or malformed metadata. */
  }
}

async function readBytes(
  file: FileHandle,
  count: number,
  offset = 0,
): Promise<Buffer> {
  const bytes = Buffer.alloc(count);
  const { bytesRead } = await file.read(bytes, 0, count, offset);
  return bytes.subarray(0, bytesRead);
}

/** Inspect at most a fixed prefix of a gzip; never expand a complete transcript to list it. */
async function archivePrefix(
  file: FileHandle,
  limit = PREFIX_LIMIT,
): Promise<Buffer> {
  const load = Readable.from([
    await readBytes(file, ARCHIVED_COMPRESSED_LIMIT),
  ]);
  const gzip = createGunzip({
    chunkSize: 8192,
    finishFlush: constants.Z_SYNC_FLUSH,
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of load.pipe(gzip) as AsyncIterable<Buffer>) {
      const next = chunk.subarray(0, limit - bytes);
      chunks.push(next);
      bytes += next.length;
      if (bytes >= limit) break;
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    load.destroy();
    gzip.destroy();
  }
}

function namedEntry(
  chunk: Buffer,
  startsAtBoundary: boolean,
): { title?: string } | undefined {
  const end = chunk.lastIndexOf(10);
  if (end < 0) return;
  const lines = chunk.subarray(0, end).toString("utf8").split("\n");
  if (!startsAtBoundary) lines.shift();
  for (const line of lines.reverse()) {
    if (line.length > 4096 || !line.includes('"session_info"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === "session_info" && typeof entry.name === "string")
        return { title: safeTitle(entry.name) };
    } catch {
      /* Ignore incomplete and malformed metadata lines. */
    }
  }
}

async function inspect(
  dir: FileHandle,
  name: string,
  archived: boolean,
  details = true,
): Promise<ScannedSession | undefined> {
  const source = archived ? ARCHIVED.exec(name)?.[2] : name;
  const id = source && NAME.exec(source)?.[1];
  if (!source || !id || name.length > 255) return;
  try {
    const path = anchored(dir, name);
    const before = await statOptional(path);
    if (
      !before ||
      !privateRegular(before) ||
      before.size > BigInt(archived ? MAX_ARCHIVE_BYTES : MAX_BYTES) ||
      (archived && (before.mode & 0o777n) !== 0o600n)
    )
      return;
    const file = await open(path, OPEN_FLAGS);
    try {
      const expected = identity(before);
      if (identity(await file.stat({ bigint: true })) !== expected) return;
      const limit = details ? PREFIX_LIMIT : 8192;
      const prefix = archived
        ? archiveTranscriptPrefix(
            await archivePrefix(file, limit + SNAPSHOT_FRAME_LIMIT),
            limit,
          )
        : await readBytes(file, limit);
      const metadata = decodeTranscriptHeader(prefix.subarray(0, 8192));
      if (
        metadata.id !== id ||
        !safeCwd(metadata.cwd) ||
        typeof metadata.version !== "number" ||
        ![1, 2, 3].includes(metadata.version) ||
        (archived && metadata.parent !== undefined)
      )
        return;
      let newest: { title?: string } | undefined;
      let prefixTitle: string | undefined;
      if (details) {
        const offset = Number(before.size) - PREFIX_LIMIT;
        const tail =
          !archived && offset > 0
            ? await readBytes(file, PREFIX_LIMIT, offset)
            : undefined;
        if (tail || archived) {
          newest = tail && namedEntry(tail, false);
          prefixTitle = namedEntry(prefix, true)?.title;
        } else newest = namedEntry(prefix, true);
      }
      if (identity(await file.stat({ bigint: true })) !== expected) return;
      return {
        name,
        source,
        identity: expected,
        id,
        cwd: metadata.cwd,
        archived,
        title: newest?.title,
        exactTitle: newest !== undefined,
        prefixTitle,
        parent: metadata.parent,
      };
    } finally {
      await file.close();
    }
  } catch {
    /* Unsafe, transient and malformed files are not candidates. */
  }
}

/** Read-only catalog of managed Pi journals; duplicates are not selectable. */
export async function listLibrarySessions(
  home: string,
  ids?: readonly string[],
): Promise<LibrarySession[]> {
  if (ids?.length === 0) return [];
  const filter = ids && new Set(ids);
  const wanted = (source: string) =>
    !filter || filter.has(NAME.exec(source)?.[1] ?? "");
  return (
    (await withOperatorDirectory(
      home,
      SESSION_DIRECTORY,
      true,
      async (root) => {
        privateDirectory(await root.stat({ bigint: true }));
        const all: ScannedSession[] = [];
        // Limit per-entry reads and total directory entries (the retention scanner caps either directory at 2,048).
        for (const name of await names(root, ".jsonl")) {
          if (!wanted(name)) continue;
          const entry = await inspect(root, name, false);
          if (entry) all.push(entry);
        }
        await withOperatorDirectory(
          home,
          [...SESSION_DIRECTORY, "archived"],
          true,
          async (archive) => {
            privateDirectory(await archive.stat({ bigint: true }));
            for (const name of await names(archive, ".gz")) {
              if (!wanted(ARCHIVED.exec(name)?.[2] ?? "")) continue;
              const entry = await inspect(archive, name, true);
              if (entry) all.push(entry);
            }
          },
        );
        const counts = new Map<string, number>();
        for (const item of all)
          counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
        const unique = all.filter((item) => counts.get(item.id) === 1);
        await withOperatorDirectory(
          home,
          OPEN_DIRECTORY,
          true,
          async (meta) => {
            privateDirectory(await meta.stat({ bigint: true }));
            for (const item of unique) {
              item.lastOpened = await openInfo(meta, item);
              if (!item.exactTitle) {
                const stored = await titleInfo(meta, item);
                if (stored) {
                  item.title = stored.title;
                  item.exactTitle = true;
                }
              }
            }
          },
        ).catch(() => undefined);
        return unique
          .map(({ prefixTitle, exactTitle, ...item }) => ({
            ...item,
            title: exactTitle ? item.title : prefixTitle,
          }))
          .sort(
            (a, b) =>
              (b.lastOpened ?? 0) - (a.lastOpened ?? 0) ||
              b.source.localeCompare(a.source),
          );
      },
    )) ?? []
  );
}

/** Use before an action; the actual action still enforces its native permission and writer/retention guard. */
export async function revalidateLibrarySession(
  home: string,
  selected: LibrarySession,
): Promise<boolean> {
  const archived = selected.archived;
  return (
    (await withOperatorDirectory(
      home,
      archived ? [...SESSION_DIRECTORY, "archived"] : SESSION_DIRECTORY,
      true,
      async (dir) => {
        privateDirectory(await dir.stat({ bigint: true }));
        const now = await inspect(dir, selected.name, archived, false);
        return (
          !!now &&
          now.id === selected.id &&
          now.cwd === selected.cwd &&
          now.source === selected.source &&
          now.identity === selected.identity
        );
      },
    )) ?? false
  );
}

function managedSession(
  home: string,
  owner: SessionManager,
): Pick<LibrarySession, "source" | "id" | "cwd"> | undefined {
  const root = join(home, ...SESSION_DIRECTORY);
  const file = owner.getSessionFile();
  const id = owner.getSessionId();
  const cwd = owner.getCwd();
  const header = owner.getHeader();
  if (
    !file ||
    owner.getSessionDir() !== root ||
    dirname(file) !== root ||
    !safeCwd(cwd) ||
    NAME.exec(basename(file))?.[1] !== id ||
    header?.id !== id ||
    header.cwd !== cwd
  )
    return;
  return { source: basename(file), id, cwd };
}

async function writeMetadata(
  home: string,
  name: string,
  content: string,
  current = () => true,
): Promise<boolean> {
  return (
    (await withOperatorDirectory(
      home,
      OPEN_DIRECTORY,
      false,
      async (dir) => {
        privateDirectory(await dir.stat({ bigint: true }));
        const temp = anchored(dir, ".meta-" + randomUUID());
        const handle = await open(temp, "wx", 0o600);
        try {
          try {
            await handle.writeFile(content);
          } finally {
            await handle.close();
          }
          if (!current()) return false;
          renameSync(temp, anchored(dir, name));
          return true;
        } finally {
          await unlink(temp).catch(() => undefined);
        }
      },
      true,
    )) ?? false
  );
}

/** Record a real managed primary-session open; never infer it from mtime or session header timestamps. */
export async function recordLibraryOpen(
  home: string,
  ctx: { sessionManager: SessionManager },
  opened = Date.now(),
  current = () => true,
): Promise<boolean> {
  const owner = ctx.sessionManager;
  const item = managedSession(home, owner);
  if (
    !item ||
    !current() ||
    !Number.isSafeInteger(opened) ||
    opened <= 0 ||
    opened > 8.64e15
  )
    return false;
  return (
    (await withOperatorDirectory(
      home,
      SESSION_DIRECTORY,
      true,
      async (root) => {
        privateDirectory(await root.stat({ bigint: true }));
        const entry = await inspect(root, item.source, false, false);
        if (
          !entry ||
          entry.id !== item.id ||
          entry.cwd !== item.cwd ||
          !current()
        )
          return false;
        return writeMetadata(
          home,
          openKey(item.source),
          JSON.stringify({ lastOpened: opened, cwdKey: digest(item.cwd) }),
          () => {
            const latest = lstatSync(anchored(root, item.source), {
              bigint: true,
              throwIfNoEntry: false,
            });
            return (
              current() &&
              ctx.sessionManager === owner &&
              owner.getSessionFile() ===
                join(home, ...SESSION_DIRECTORY, item.source) &&
              !!latest &&
              identity(latest) === entry.identity
            );
          },
        );
      },
    )) ?? false
  );
}

/** Preserve native title metadata when it falls outside the bounded journal scan (including older archives). */
export async function recordLibraryTitle(
  home: string,
  ctx: { sessionManager: SessionManager },
): Promise<void> {
  const item = managedSession(home, ctx.sessionManager);
  if (!item) return;
  const title = safeTitle(ctx.sessionManager.getSessionName()) ?? null;
  await withOperatorDirectory(home, SESSION_DIRECTORY, true, async (root) => {
    privateDirectory(await root.stat({ bigint: true }));
    const entry = await inspect(root, item.source, false, false);
    if (!entry || entry.id !== item.id || entry.cwd !== item.cwd) return;
    await writeMetadata(
      home,
      titleKey(item.source),
      JSON.stringify({ cwdKey: digest(item.cwd), title }),
      () => {
        const latest = lstatSync(anchored(root, item.source), {
          bigint: true,
          throwIfNoEntry: false,
        });
        return (
          !!latest &&
          identity(latest) === entry.identity &&
          (safeTitle(ctx.sessionManager.getSessionName()) ?? null) === title
        );
      },
    );
  });
}

/** Remove auxiliary library data only after the last recovery copy is gone; caller holds retention's writer gate. */
export async function removeLibraryMetadata(
  home: string,
  source: string,
): Promise<void> {
  if (!NAME.test(source)) return;
  await withOperatorDirectory(home, OPEN_DIRECTORY, true, async (dir) => {
    privateDirectory(await dir.stat({ bigint: true }));
    for (const key of [titleKey(source), openKey(source)]) {
      try {
        await unlink(anchored(dir, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    await dir.sync();
  });
}

/** Caller holds the retention writer gate. Only owned, recognized sidecars with no possible recovery copy are removed. */
export async function pruneOrphanLibraryMetadata(
  home: string,
  current = () => true,
): Promise<number> {
  return (
    (await withOperatorDirectory(home, OPEN_DIRECTORY, true, async (meta) => {
      privateDirectory(await meta.stat({ bigint: true }));
      if (!current()) return 0;
      const keep = new Set<string>();
      const protect = (source: string) => {
        if (NAME.test(source)) keep.add(digest(source));
      };
      await withOperatorDirectory(
        home,
        SESSION_DIRECTORY,
        false,
        async (root) => {
          privateDirectory(await root.stat({ bigint: true }));
          for (const name of await names(root, ".jsonl")) protect(name);
        },
      );
      await withOperatorDirectory(
        home,
        [...SESSION_DIRECTORY, "archived"],
        true,
        async (dir) => {
          privateDirectory(await dir.stat({ bigint: true }));
          for (const name of await names(dir, ".gz")) {
            const source = ARCHIVED.exec(name)?.[2];
            if (source) protect(source);
          }
        },
      );
      const familiesVerified = await withOperatorDirectory(
        home,
        [...SESSION_DIRECTORY, "archived-families"],
        true,
        async (dir) => {
          privateDirectory(await dir.stat({ bigint: true }));
          for (const name of await names(dir, ".family.gz", 256)) {
            if (!current()) return false;
            const id = FAMILY_ARCHIVE.exec(name)?.[1];
            if (!id) return false;
            const path = anchored(dir, name);
            const before = await statOptional(path);
            if (
              !before ||
              !privateRegular(before) ||
              (before.mode & 0o777n) !== 0o600n
            )
              return false;
            const file = await open(path, OPEN_FLAGS);
            try {
              const expected = identity(before);
              if (identity(await file.stat({ bigint: true })) !== expected)
                return false;
              const parent = familyParentFromPrefix(
                await archivePrefix(file),
                id,
              );
              const after = await statOptional(path);
              if (
                !parent ||
                !after ||
                identity(after) !== expected ||
                identity(await file.stat({ bigint: true })) !== expected
              )
                return false;
              protect(parent);
            } finally {
              await file.close();
            }
          }
          return true;
        },
      );
      if (familiesVerified === false || !current()) return 0;

      let removed = 0;
      const entries = await opendir("/proc/self/fd/" + meta.fd);
      for await (const { name } of entries) {
        if (!current() || removed >= PRUNE_BATCH) break;
        const key = SIDECAR.exec(name)?.[1];
        if (!key || keep.has(key)) continue;
        const path = anchored(meta, name);
        const info = await statOptional(path);
        if (
          !info ||
          !privateRegular(info) ||
          (info.mode & 0o777n) !== 0o600n ||
          info.size > BigInt(METADATA_LIMIT)
        )
          continue;
        if (!current()) break;
        await unlink(path);
        ++removed;
      }
      if (removed) await meta.sync();
      return removed;
    })) ?? 0
  );
}
