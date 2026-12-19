import { open, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import { anchored } from "../agents/operator-files.ts";
import {
  ARCHIVED,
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
  statOptional,
  withDirectories,
  SESSION_ID_INPUT,
  type RetentionFile,
} from "./retention/files.ts";
import { removeSessionAuxiliaryState } from "./retention/auxiliary.ts";
import {
  archiveOne,
  usesReusableSecondary,
  type RetentionActive,
} from "./retention/archive.ts";

const PAGE_SIZE = 16;
const TITLE_TAIL = 8 * 1024;
export { SESSION_ID_INPUT } from "./retention/files.ts";

export { SessionAuxiliaryCleanupError } from "./retention/auxiliary.ts";

export interface RemovableSession extends RetentionFile {
  id: string;
  size: number;
  modified: number;
  title?: string;
}

async function safeTitle(
  root: FileHandle,
  item: RemovableSession,
): Promise<string | undefined> {
  const file = await open(anchored(root, item.name), OPEN_FLAGS);
  try {
    if (identity(await file.stat({ bigint: true })) !== item.identity)
      throw new Error("Session changed.");
    const tail = Buffer.alloc(Math.min(TITLE_TAIL, item.size));
    const offset = item.size - tail.length;
    const { bytesRead } = await file.read(tail, 0, tail.length, offset);
    const lines = tail.subarray(0, bytesRead).toString("utf8").split("\n");
    if (offset) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes('"session_info"')) continue;
      try {
        const entry: unknown = JSON.parse(line);
        if (
          entry &&
          typeof entry === "object" &&
          "type" in entry &&
          entry.type === "session_info" &&
          "name" in entry &&
          typeof entry.name === "string"
        ) {
          return (
            Array.from(
              entry.name
                .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
                .replace(/\s+/gu, " ")
                .trim(),
            )
              .slice(0, 64)
              .join("") || undefined
          );
        }
      } catch {
        /* No complete title in this chunk. */
      }
    }
  } finally {
    await file.close();
  }
}

async function inspect(
  root: FileHandle,
  archive: FileHandle | undefined,
  cwd: string,
  filter: { name?: string; idPrefix?: string } = {},
): Promise<RemovableSession[]> {
  const linked = new Set<string>();
  const duplicates = new Set<string>();
  const ids = new Set<string>();
  const candidates: RemovableSession[] = [];
  for (const name of await names(root, ".jsonl")) {
    const stat = await statOptional(anchored(root, name));
    if (!stat || !privateRegular(stat))
      throw new Error("Session references could not be verified.");
    const meta = await header(root, name, stat);
    if (ids.has(meta.id)) duplicates.add(meta.id);
    ids.add(meta.id);
    if (meta.parent) {
      linked.add(name);
      linked.add(basename(meta.parent));
    }
    if (
      !restorableSessionHeader(meta, name, cwd) ||
      stat.size > BigInt(MAX_BYTES) ||
      (filter.name !== undefined && name !== filter.name) ||
      (filter.idPrefix !== undefined && !meta.id.startsWith(filter.idPrefix))
    )
      continue;
    candidates.push({
      name,
      source: name,
      id: meta.id,
      identity: identity(stat),
      size: Number(stat.size),
      modified: Number(stat.mtimeMs),
    });
  }
  if (archive) {
    for (const name of await names(archive, ".gz")) {
      const source = ARCHIVED.exec(name)?.[2];
      if (source) {
        linked.add(source);
        const id = NAME.exec(source)?.[1];
        if (id) linked.add(id);
      }
    }
  }
  return candidates.filter(
    (item) =>
      !linked.has(item.name) &&
      !linked.has(item.id) &&
      !duplicates.has(item.id),
  );
}

/** Read-only suggestions; selecting an ID still runs the complete review. */
export function suggestSessionIds(
  home: string,
  cwd: string,
  prefix: string,
  active: RetentionActive,
): Promise<string[]> {
  if (prefix && !SESSION_ID_INPUT.test(prefix)) return Promise.resolve([]);
  return withDirectories(home, false, async (root, archive) => {
    const entries = (
      await inspect(root, archive, cwd, { idPrefix: prefix })
    ).reverse();
    return entries
      .sort((a, b) => Number(b.id === active.id) - Number(a.id === active.id))
      .slice(0, PAGE_SIZE)
      .map((item) => item.id);
  });
}

/** Caller holds the writer guard. No filename is accepted from the editor. */
export function findRemovableSession(
  home: string,
  cwd: string,
  id: string,
): Promise<RemovableSession | undefined> {
  if (!SESSION_ID_INPUT.test(id)) return Promise.resolve(undefined);
  return withDirectories(home, false, async (root, archive) => {
    const selected = (await inspect(root, archive, cwd, { idPrefix: id })).find(
      (item) => item.id === id,
    );
    return selected
      ? { ...selected, title: await safeTitle(root, selected) }
      : null;
  }).then((item) => item ?? undefined);
}

/** Only default Harmony storage and the current project's sessions are listed. */
export function listRemovableSessions(
  home: string,
  cwd: string,
  active: RetentionActive,
  after?: string,
): Promise<{ entries: RemovableSession[]; next?: string }> {
  return withDirectories(home, false, async (root, archive) => {
    const sorted = (await inspect(root, archive, cwd)).sort((a, b) =>
      a.name < b.name ? 1 : a.name > b.name ? -1 : 0,
    );
    const isCurrent = (item: RemovableSession) =>
      item.id === active.id && item.name === active.filename;
    const selected = after === undefined ? sorted.find(isCurrent) : undefined;
    const eligible = sorted.filter(
      (item) => !isCurrent(item) && (after === undefined || item.name < after),
    );
    const page = eligible.slice(0, PAGE_SIZE);
    const entries: RemovableSession[] = [];
    for (const item of selected ? [selected, ...page] : page) {
      // This listing doesn't change files. Full dependency/content checks run
      // on the one chosen transcript before confirmation and again at deletion.
      entries.push({ ...item, title: await safeTitle(root, item) });
    }
    const last = page.at(-1);
    return {
      entries,
      ...(last && eligible.length > page.length ? { next: last.name } : {}),
    };
  });
}

export function sessionRemovalEligible(
  home: string,
  cwd: string,
  reviewed: RemovableSession,
): Promise<boolean> {
  return withDirectories(home, false, async (root, archive) => {
    const [item] = await inspect(root, archive, cwd, { name: reviewed.name });
    return (
      item?.identity === reviewed.identity &&
      !(await usesReusableSecondary(root, item, item.size))
    );
  });
}

/** Caller must hold the exclusive writer guard and have shown an exact operator review. */
export function deleteReviewedSession(
  home: string,
  cwd: string,
  reviewed: RemovableSession,
  active: RetentionActive,
  current: () => boolean,
): Promise<boolean> {
  if (
    !current() ||
    reviewed.id === active.id ||
    reviewed.name === active.filename
  )
    return Promise.resolve(false);
  return withDirectories(home, false, async (root, archive) => {
    const [item] = await inspect(root, archive, cwd, { name: reviewed.name });
    if (
      item?.identity !== reviewed.identity ||
      (await usesReusableSecondary(root, item, item.size))
    )
      return false;
    if (!removeIfUnchanged(root, reviewed, current)) return false;
    await root.sync();
    await removeSessionAuxiliaryState(home, item.id, item.name);
    return true;
  });
}

/** Caller holds the writer guard and has reviewed this exact saved session. */
export function archiveReviewedSession(
  home: string,
  cwd: string,
  reviewed: RemovableSession,
  active: RetentionActive,
  current: () => boolean,
): Promise<boolean> {
  if (
    !current() ||
    reviewed.id === active.id ||
    reviewed.name === active.filename
  )
    return Promise.resolve(false);
  return withDirectories(home, true, async (root, archive) => {
    const [item] = await inspect(root, archive, cwd, { name: reviewed.name });
    if (
      !archive ||
      reviewed.name.length > MAX_ARCHIVE_SOURCE_NAME ||
      item?.identity !== reviewed.identity ||
      (await usesReusableSecondary(root, item, item.size))
    )
      return false;
    return archiveOne(root, archive, reviewed, current);
  });
}
