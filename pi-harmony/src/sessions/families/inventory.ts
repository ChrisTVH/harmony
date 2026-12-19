// Read-only inventory for an exact, intact Harmony parent-and-children family.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { Thinking } from "../../agents/definitions/generation-fields.ts";
import { verifyChildJournalSegments } from "../children/journal.ts";
import {
  ChildAdmission,
  SecondarySessionId,
  SecondarySessionTitle,
} from "../children/rounds.ts";
import { anchored } from "../../agents/operator-files.ts";
import {
  decodeTranscriptHeader,
  header,
  identity,
  NAME,
  names,
  OPEN_FLAGS,
  privateDirectory,
  privateRegular,
  restorableSessionHeader,
  withDirectories,
} from "../retention/files.ts";
import { SESSION_DIRECTORY } from "../retention/lock.ts";

export const FAMILY_MAX_BYTES = 32 * 1024 * 1024;
export const FAMILY_MAX_FILES = 2048;
const MAX_PARENT_ENTRIES = 131_072;
const MAX_ROUNDS = 32;
const MARK = "harmony-secondary-session";
const HASH = Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" });
const ENTRY_ID = Type.String({ pattern: "^[A-Za-z0-9_-]{1,96}(?![\\s\\S])" });
const DateText = Type.String({ minLength: 24, maxLength: 24 });
const closed = { additionalProperties: false } as const;
const BaseAck = {
  session_id: SecondarySessionId,
  round: Type.Integer({ minimum: 1, maximum: MAX_ROUNDS }),
  digest: HASH,
};
const Completed = Type.Object(BaseAck, closed);
const Checkpoint = Type.Object(
  {
    ...BaseAck,
    binding: HASH,
    evidence: HASH,
    title: SecondarySessionTitle,
    created_at: DateText,
    updated_at: DateText,
    child: Type.Object(
      {
        pin: Type.Object(
          {
            provider: Type.String({ minLength: 1, maxLength: 128 }),
            model: Type.String({ minLength: 1, maxLength: 128 }),
            thinking: Thinking,
          },
          closed,
        ),
        journal: HASH,
      },
      closed,
    ),
  },
  closed,
);
const Entry = Type.Object({
  type: Type.String({ minLength: 1, maxLength: 128 }),
  id: ENTRY_ID,
  parentId: Type.Union([ENTRY_ID, Type.Null()]),
  customType: Type.Optional(Type.String()),
  data: Type.Optional(Type.Unknown()),
});

export interface FamilyInventoryFile {
  readonly key: string;
  readonly bytes: Buffer;
  readonly identity: string;
  readonly mtimeMs: number;
}

export interface FamilyInventory {
  readonly id: string;
  readonly cwd: string;
  readonly parentName: string;
  readonly files: readonly FamilyInventoryFile[];
}

type Marker = {
  id: string;
  admission: { entryId: string; origin: string };
  acknowledgments: { entryId: string; data: Static<typeof Completed> }[];
};

function bad(detail: string): never {
  throw new Error(`Session family cannot be verified: ${detail}.`);
}

function text(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

function nativeMarkers(bytes: Buffer): Marker[] {
  const lines = text(bytes).split("\n");
  if (lines.pop() !== "" || lines.length > MAX_PARENT_ENTRIES + 1)
    return bad("invalid or oversized parent journal");
  const parents = new Map<string, string | null>();
  const children = new Map<string | null, string[]>();
  const marked = new Map<string, Marker>();
  let files = 1;
  for (let index = 1; index < lines.length; index++) {
    const value: unknown = JSON.parse(lines[index]!);
    if (
      !Value.Check(Entry, value) ||
      parents.has(value.id) ||
      (value.parentId !== null && !parents.has(value.parentId))
    )
      return bad("invalid parent branch structure");
    parents.set(value.id, value.parentId);
    const siblings = children.get(value.parentId);
    if (siblings) siblings.push(value.id);
    else children.set(value.parentId, [value.id]);
    if (value.type !== "custom" || value.customType !== MARK) continue;
    if (Value.Check(ChildAdmission, value.data)) {
      const id = value.data.session_id;
      const origin = value.data.origin ?? value.parentId;
      if (!origin || marked.has(id)) return bad("ambiguous child admission");
      marked.set(id, {
        id,
        admission: { entryId: value.id, origin },
        acknowledgments: [],
      });
    } else if (Value.Check(Completed, value.data)) {
      const row = marked.get(value.data.session_id);
      if (!row || value.data.round !== row.acknowledgments.length + 1)
        return bad("legacy or out-of-order child checkpoint");
      row.acknowledgments.push({ entryId: value.id, data: value.data });
      files += 4;
      if (files > FAMILY_MAX_FILES) return bad("file-count limit exceeded");
    } else return bad("unrecognized secondary marker");
  }
  if (!marked.size)
    return bad("no native child has a completed acknowledgment");

  // Compare ancestry for every acknowledged round, including inactive branches.
  const bounds = new Map<string, [number, number]>();
  const pending = (children.get(null) ?? []).map((id) => ({
    id,
    leave: false,
  }));
  let order = 0;
  while (pending.length) {
    const at = pending.pop()!;
    if (at.leave) {
      bounds.get(at.id)![1] = order;
      continue;
    }
    bounds.set(at.id, [++order, 0]);
    pending.push({ id: at.id, leave: true });
    for (const id of children.get(at.id) ?? [])
      pending.push({ id, leave: false });
  }
  const ancestor = (before: string, after: string): boolean => {
    const left = bounds.get(before),
      right = bounds.get(after);
    return !!left && !!right && left[0] < right[0] && left[1] >= right[0];
  };
  for (const row of marked.values()) {
    if (
      !row.acknowledgments.length ||
      !ancestor(row.admission.origin, row.admission.entryId)
    ) {
      return bad("unsettled child or invalid child origin");
    }
    let preceding = row.admission.entryId;
    for (const ack of row.acknowledgments) {
      if (!ancestor(preceding, ack.entryId))
        return bad("a child checkpoint crosses primary branches");
      preceding = ack.entryId;
    }
  }
  return [...marked.values()];
}

async function privateSubdirectory(
  parent: FileHandle,
  name: string,
): Promise<FileHandle> {
  const dir = await open(
    anchored(parent, name),
    OPEN_FLAGS | constants.O_DIRECTORY,
  );
  try {
    privateDirectory(await dir.stat({ bigint: true }));
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

function fileAllowed(
  info: BigIntStats,
  privateMode: boolean,
  empty: boolean,
): boolean {
  if (empty)
    return (
      info.isFile() &&
      Number(info.uid) === process.getuid?.() &&
      (info.mode & 0o777n) === 0o600n &&
      info.nlink === 1n &&
      info.size === 0n
    );
  return (
    privateRegular(info) && (!privateMode || (info.mode & 0o777n) === 0o600n)
  );
}

async function exactRead(
  dir: FileHandle,
  name: string,
  limit: number,
  privateMode: boolean,
  empty: boolean,
): Promise<{ bytes: Buffer; identity: string; mtimeMs: number }> {
  const path = anchored(dir, name);
  const file = await open(path, OPEN_FLAGS);
  try {
    const before = await file.stat({ bigint: true });
    if (!fileAllowed(before, privateMode, empty) || before.size > BigInt(limit))
      return bad("unsafe or oversized member");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(64 * 1024, bytes.length - offset),
        offset,
      );
      if (!bytesRead) return bad("member was shortened during the read");
      offset += bytesRead;
    }
    const stamp = identity(before);
    if (
      stamp !== identity(await file.stat({ bigint: true })) ||
      stamp !== identity(await lstat(path, { bigint: true }))
    ) {
      return bad("member changed during the read");
    }
    return { bytes, identity: stamp, mtimeMs: Number(before.mtimeMs) };
  } finally {
    await file.close();
  }
}

async function entries(dir: FileHandle): Promise<string[]> {
  const found: string[] = [];
  const scan = await opendir("/proc/self/fd/" + dir.fd);
  for await (const entry of scan) {
    if (found.length >= FAMILY_MAX_FILES)
      return bad("directory scan limit exceeded");
    found.push(entry.name);
  }
  return found;
}

async function rejectNativeLinks(
  root: FileHandle,
  parentName: string,
  childIds: ReadonlySet<string>,
): Promise<void> {
  for (const name of await names(root, ".jsonl")) {
    if (name === parentName) continue;
    const info = await lstat(anchored(root, name), { bigint: true });
    if (!NAME.test(name) || !privateRegular(info))
      return bad("unverifiable sibling session");
    const metadata = await header(root, name, info);
    if (NAME.exec(name)?.[1] !== metadata.id)
      return bad("unverifiable sibling identifier");
    const origin = metadata.parent;
    if (
      origin &&
      (basename(origin) === parentName ||
        origin
          .split("/")
          .some(
            (part, index, parts) =>
              part === "children" && childIds.has(parts[index + 1] ?? ""),
          ))
    ) {
      return bad(
        "a linked native Pi session is outside the family archive pilot",
      );
    }
  }
}

function checkpoint(
  bytes: Buffer,
  ack: Static<typeof Completed>,
): Static<typeof Checkpoint> {
  const parsed: unknown = JSON.parse(text(bytes));
  if (
    !Value.Check(Checkpoint, parsed) ||
    parsed.session_id !== ack.session_id ||
    parsed.round !== ack.round ||
    parsed.digest !== ack.digest
  )
    return bad("legacy or mismatched child checkpoint");
  const { digest, ...payload } = parsed;
  if (
    createHash("sha256").update(JSON.stringify(payload)).digest("hex") !==
    digest
  ) {
    return bad("child checkpoint digest does not match the parent");
  }
  return parsed;
}

function samePin(
  a: Static<typeof Checkpoint>["child"]["pin"],
  b: typeof a,
): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.thinking === b.thinking
  );
}

function familyParent(parent: Buffer, parentName: string, expectedCwd: string) {
  const metadata = decodeTranscriptHeader(parent.subarray(0, 8192));
  if (!restorableSessionHeader(metadata, parentName, expectedCwd))
    return bad("mismatched parent or unsupported native link");
  return metadata;
}

/** Verify every bundled member against the exact parent/branch and journal bindings. */
export function verifyFamilyInventoryBytes(
  files: readonly Pick<FamilyInventoryFile, "key" | "bytes">[],
  expectedParentPath: string,
  expectedCwd: string,
): { id: string; cwd: string; parentName: string } {
  const parentName = basename(expectedParentPath);
  if (
    !NAME.test(parentName) ||
    !isAbsolute(expectedCwd) ||
    !isAbsolute(expectedParentPath) ||
    files.length < 1 ||
    files.length > FAMILY_MAX_FILES
  )
    return bad("invalid bundled parent or file count");
  let size = 0;
  const byKey = new Map<string, Buffer>();
  for (const file of files) {
    if (!Buffer.isBuffer(file.bytes) || byKey.has(file.key))
      return bad("invalid or duplicated bundled member");
    size += file.bytes.length;
    if (size > FAMILY_MAX_BYTES) return bad("bundled size limit exceeded");
    byKey.set(file.key, file.bytes);
  }
  const take = (key: string, limit: number, empty = false): Buffer => {
    const bytes = byKey.get(key);
    if (!bytes || bytes.length > limit || (bytes.length === 0) !== empty)
      return bad("missing or oversized bundled member");
    byKey.delete(key);
    return bytes;
  };
  const parent = take(parentName, FAMILY_MAX_BYTES);
  const metadata = familyParent(parent, parentName, expectedCwd);
  for (const child of nativeMarkers(parent)) {
    const hash = createHash("sha256");
    let first: Static<typeof Checkpoint> | undefined;
    let last: Static<typeof Checkpoint> | undefined;
    const completeSegments: Buffer[] = [];
    for (const [index, { data }] of child.acknowledgments.entries()) {
      const round = index + 1;
      const record = checkpoint(
        take(`secondary/${child.id}.${round}.json`, 72 * 1024),
        data,
      );
      take(`secondary/${child.id}.${round}.claim`, 0, true);
      first ??= record;
      if (
        record.binding !== first.binding ||
        record.evidence !== first.evidence ||
        record.created_at !== first.created_at ||
        !samePin(record.child.pin, first.child.pin)
      )
        return bad("changed child scope or worker pin");
      const prefix = `children/${child.id}/${round}`;
      const limit = round === 1 ? 128 * 1024 : 64 * 1024;
      const admitted = take(prefix + ".admitted.jsonl", limit);
      const complete = take(prefix + ".completed.jsonl", limit);
      if (
        complete.length <= admitted.length ||
        !complete.subarray(0, admitted.length).equals(admitted) ||
        admitted[admitted.length - 1] !== 10 ||
        complete.subarray(admitted.length).indexOf(10) !==
          complete.length - admitted.length - 1
      ) {
        return bad("admitted child segment does not match its acknowledgment");
      }
      hash.update(complete);
      if (hash.copy().digest("hex") !== record.child.journal)
        return bad("child journal digest does not match the parent");
      completeSegments.push(complete);
      last = record;
    }
    if (!last) return bad("no child checkpoint");
    const validated = verifyChildJournalSegments(
      {
        id: child.id,
        cwd: expectedCwd,
        parentSession: expectedParentPath,
        ...last.child.pin,
      },
      completeSegments,
    );
    if (validated.digest !== last.child.journal)
      return bad("invalid child journal projection");
  }
  if (byKey.size) return bad("unsettled or unexpected bundled state");
  return { id: metadata.id, cwd: expectedCwd, parentName };
}

interface InventoryOptions {
  /** Active path, used when inspecting a private staged bundle before restore. */
  expectedParentPath?: string;
}

export async function readFamilyInventory(
  home: string,
  parentName: string,
  expectedCwd: string,
  options: InventoryOptions = {},
): Promise<FamilyInventory> {
  const parentPath =
    options.expectedParentPath ?? join(home, ...SESSION_DIRECTORY, parentName);
  if (
    !NAME.test(parentName) ||
    !isAbsolute(expectedCwd) ||
    !isAbsolute(parentPath) ||
    basename(parentPath) !== parentName
  ) {
    return bad("invalid parent name or workspace");
  }
  return withDirectories(home, false, async (root) => {
    const files: FamilyInventoryFile[] = [];
    let used = 0;
    const take = async (
      dir: FileHandle,
      name: string,
      key: string,
      limit: number,
      privateMode = true,
      empty = false,
    ) => {
      if (files.length >= FAMILY_MAX_FILES)
        return bad("file-count limit exceeded");
      const file = await exactRead(
        dir,
        name,
        Math.min(limit, FAMILY_MAX_BYTES - used),
        privateMode,
        empty,
      );
      used += file.bytes.length;
      files.push({ key, ...file });
      return file.bytes;
    };
    const parent = await take(
      root,
      parentName,
      parentName,
      FAMILY_MAX_BYTES,
      false,
    );
    familyParent(parent, parentName, expectedCwd);
    const markers = nativeMarkers(parent);
    const ids = new Set(markers.map((row) => row.id));
    await rejectNativeLinks(root, parentName, ids);

    const checkpointDir = await privateSubdirectory(root, "secondary");
    try {
      const journalsDir = await privateSubdirectory(root, "children");
      try {
        const auxiliary = await entries(checkpointDir);
        for (const child of markers) {
          const dir = await privateSubdirectory(journalsDir, child.id);
          try {
            const rounds = child.acknowledgments.length;
            const expectedSegments = new Set<string>();
            const expectedAuxiliary = new Set<string>();
            for (let round = 1; round <= rounds; round++) {
              expectedSegments.add(round + ".admitted.jsonl");
              expectedSegments.add(round + ".completed.jsonl");
              expectedAuxiliary.add(child.id + "." + round + ".claim");
              expectedAuxiliary.add(child.id + "." + round + ".json");
            }
            const actualSegments = await entries(dir);
            const actualAuxiliary = auxiliary.filter((name) =>
              name.startsWith(child.id + "."),
            );
            if (
              actualSegments.length !== expectedSegments.size ||
              actualSegments.some((name) => !expectedSegments.has(name)) ||
              actualAuxiliary.length !== expectedAuxiliary.size ||
              actualAuxiliary.some((name) => !expectedAuxiliary.has(name))
            ) {
              return bad("unsettled or unexpected child state");
            }
            for (let round = 1; round <= rounds; round++) {
              const recordName = child.id + "." + round + ".json";
              const claimName = child.id + "." + round + ".claim";
              await take(
                checkpointDir,
                recordName,
                "secondary/" + recordName,
                72 * 1024,
              );
              await take(
                checkpointDir,
                claimName,
                "secondary/" + claimName,
                0,
                true,
                true,
              );
              const admittedName = round + ".admitted.jsonl",
                completedName = round + ".completed.jsonl";
              const limit = round === 1 ? 128 * 1024 : 64 * 1024;
              const prefix = "children/" + child.id + "/";
              await take(dir, admittedName, prefix + admittedName, limit);
              await take(dir, completedName, prefix + completedName, limit);
            }
            if (
              identity(await dir.stat({ bigint: true })) !==
              identity(
                await lstat(anchored(journalsDir, child.id), { bigint: true }),
              )
            ) {
              return bad("child directory was replaced during scanning");
            }
          } finally {
            await dir.close();
          }
        }
      } finally {
        await journalsDir.close();
      }
    } finally {
      await checkpointDir.close();
    }
    if (
      files[0]?.identity !==
      identity(await lstat(anchored(root, parentName), { bigint: true }))
    ) {
      return bad("parent changed during scanning");
    }
    return {
      ...verifyFamilyInventoryBytes(files, parentPath, expectedCwd),
      files,
    };
  });
}
