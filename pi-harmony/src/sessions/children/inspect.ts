//  Read-only projection for the operator's child-session selector. Never a model tool.
import {
  CURRENT_SESSION_VERSION,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import { verifyJournalAsync } from "../../agents/primary/session-journal.ts";
import {
  readChildJournal,
  type ChildJournal,
  type ChildJournalIdentity,
} from "./journal.ts";
import { requireLinearBranch } from "./parent-branch.ts";
import { childAcknowledgments, type ChildAcknowledgment } from "./rounds.ts";

const DIRECTORY = [".pi", "harmony", "sessions", "children"];
const FIRST_LIMIT = 128 * 1024;
const NEXT_LIMIT = 64 * 1024;
const HEADER_LIMIT = 56 * 1024;
const Header = Type.Object(
  {
    type: Type.Literal("session"),
    version: Type.Literal(CURRENT_SESSION_VERSION),
    id: Type.String(),
    cwd: Type.String(),
    parentSession: Type.String(),
    timestamp: Type.String(),
  },
  { additionalProperties: false },
);

export type ChildInspectorContext = Pick<
  ExtensionContext,
  "cwd" | "sessionManager"
>;
export interface ChildSessionRow {
  readonly id: string;
  readonly title: string;
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly round: number;
  readonly acknowledgmentId: string;
  readonly acknowledgmentDigest: string;
}
type ParentProof = ReturnType<typeof parentProof>;
const issued = new WeakMap<
  ChildSessionRow,
  { parent: ParentProof; home: string; row: ChildAcknowledgment }
>();

function parentProof(ctx: ChildInspectorContext) {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile();
  const header = manager.getHeader();
  const head = manager.getLeafId();
  const id = manager.getSessionId();
  if (
    !file ||
    !head ||
    !isAbsolute(file) ||
    !isAbsolute(ctx.cwd) ||
    header?.id !== id ||
    header.cwd !== ctx.cwd ||
    manager.getCwd() !== ctx.cwd
  ) {
    throw new Error(
      "Opening secondary history requires the current saved primary session.",
    );
  }
  return {
    manager,
    file,
    head,
    id,
    cwd: ctx.cwd,
    entries: manager.getEntries().length,
  };
}

function sameParent(ctx: ChildInspectorContext, expected: ParentProof): void {
  const current = parentProof(ctx);
  if (
    current.manager !== expected.manager ||
    current.file !== expected.file ||
    current.head !== expected.head ||
    current.id !== expected.id ||
    current.cwd !== expected.cwd ||
    current.entries !== expected.entries
  ) {
    throw new Error(
      "The primary session changed. Reopen the secondary selector.",
    );
  }
}

function assertParent(
  ctx: ChildInspectorContext,
  expected: ParentProof,
  origin?: string,
): void {
  sameParent(ctx, expected);
  if (origin) requireLinearBranch(expected.manager, origin);
}

async function verifyParent(
  ctx: ChildInspectorContext,
  expected: ParentProof,
  origin?: string,
): Promise<void> {
  assertParent(ctx, expected, origin);
  await verifyJournalAsync(expected.manager, false);
  assertParent(ctx, expected, origin);
}

function childIdentity(
  parent: ParentProof,
  child: ChildAcknowledgment,
): ChildJournalIdentity {
  return {
    id: child.id,
    cwd: parent.cwd,
    parentSession: parent.file,
    ...child.pin,
  };
}

function safeSegment(info: BigIntStats, bytes: number): boolean {
  return (
    info.isFile() &&
    Number(info.uid) === process.getuid?.() &&
    (info.mode & 0o777n) === 0o600n &&
    info.nlink === 1n &&
    info.size > 0n &&
    info.size <= BigInt(bytes)
  );
}

function sameSegment(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.uid === b.uid
  );
}

/** Read only the header. Do not parse or return any prompt/answer bytes. */
async function nativeHeader(
  dir: FileHandle,
  identity: ChildJournalIdentity,
): Promise<boolean> {
  const path = anchored(dir, "1.completed.jsonl");
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat({ bigint: true });
    if (!safeSegment(before, FIRST_LIMIT)) return false;
    const prefix = Buffer.alloc(Math.min(HEADER_LIMIT, Number(before.size)));
    let offset = 0;
    while (offset < prefix.length) {
      const { bytesRead } = await file.read(
        prefix,
        offset,
        Math.min(prefix.length - offset, 512),
        offset,
      );
      if (!bytesRead) return false;
      const end = prefix.subarray(offset, offset + bytesRead).indexOf(10);
      if (end !== -1) {
        const header: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            prefix.subarray(0, offset + end),
          ),
        );
        return (
          Value.Check(Header, header) &&
          header.id === identity.id &&
          header.cwd === identity.cwd &&
          header.parentSession === identity.parentSession &&
          sameSegment(before, await file.stat({ bigint: true })) &&
          sameSegment(before, await lstat(path, { bigint: true }))
        );
      }
      offset += bytesRead;
    }
    return false;
  } finally {
    await file.close();
  }
}

async function hasCompletedJournal(
  home: string,
  identity: ChildJournalIdentity,
  round: number,
): Promise<boolean> {
  try {
    const result = await withOperatorDirectory(
      home,
      [...DIRECTORY, identity.id],
      true,
      async (dir) => {
        if (
          ((await dir.stat({ bigint: true })).mode & 0o777n) !== 0o700n ||
          !(await nativeHeader(dir, identity))
        )
          return false;
        // A detached orphan or missing/unsafe segment cannot be listed. Body integrity
        // is checked against the parent proof only when the operator selects the row.
        for (let i = 2; i <= round; i++) {
          if (
            !safeSegment(
              await lstat(anchored(dir, i + ".completed.jsonl"), {
                bigint: true,
              }),
              NEXT_LIMIT,
            )
          )
            return false;
        }
        return true;
      },
    );
    return result === true;
  } catch {
    return false;
  }
}

function sameAcknowledgment(
  a: ChildAcknowledgment,
  b: ChildAcknowledgment,
): boolean {
  return (
    a.id === b.id &&
    a.origin === b.origin &&
    a.round === b.round &&
    a.acknowledgmentId === b.acknowledgmentId &&
    a.acknowledgmentDigest === b.acknowledgmentDigest &&
    a.journalDigest === b.journalDigest
  );
}

export async function listChildSessions(
  ctx: ChildInspectorContext,
  home: string,
): Promise<readonly ChildSessionRow[]> {
  const parent = parentProof(ctx);
  await verifyParent(ctx, parent);
  const rows: ChildSessionRow[] = [];
  for (const child of await childAcknowledgments(ctx, home)) {
    if (
      !(await hasCompletedJournal(
        home,
        childIdentity(parent, child),
        child.round,
      ))
    )
      continue;
    const { id, title, round, acknowledgmentId, acknowledgmentDigest } = child;
    const row = Object.freeze({
      id,
      title,
      ...child.pin,
      round,
      acknowledgmentId,
      acknowledgmentDigest,
    });
    issued.set(row, { parent, home, row: child });
    rows.push(row);
  }
  await verifyParent(ctx, parent);
  return rows;
}

export async function openChildHistory(
  ctx: ChildInspectorContext,
  home: string,
  row: ChildSessionRow,
): Promise<ChildJournal["messages"]> {
  const proof = issued.get(row);
  if (!proof || proof.home !== home)
    throw new Error("Choose a secondary from the current selector.");
  const { parent } = proof;
  const resolve = async (): Promise<ChildAcknowledgment> => {
    assertParent(ctx, parent, proof.row.origin);
    const [verified] = await childAcknowledgments(ctx, home, proof.row.id);
    assertParent(ctx, parent, proof.row.origin);
    if (!verified || !sameAcknowledgment(verified, proof.row))
      throw new Error("The secondary changed. Reopen the selector.");
    return verified;
  };
  const verified = await resolve();
  await verifyParent(ctx, parent, verified.origin);
  const journal = await readChildJournal(
    home,
    childIdentity(parent, verified),
    verified.round,
    "completed",
  );
  if (journal.digest !== verified.journalDigest)
    throw new Error(
      "The secondary history no longer matches its parent acknowledgment.",
    );
  await resolve();
  await verifyParent(ctx, parent, verified.origin);
  return journal.messages;
}
