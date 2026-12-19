import { createHash, randomUUID } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  anchored,
  readOperatorFile,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import { identity, privateDirectory } from "../retention/files.ts";
import { SESSION_DIRECTORY } from "../retention/lock.ts";
import { readChildJournal, type ChildJournalIdentity } from "./journal.ts";
import { SecondarySessionId } from "./rounds.ts";

const CHECKPOINT = [...SESSION_DIRECTORY, "secondary"];
const BACKUP = [...SESSION_DIRECTORY, "interrupted-children"];
const MAX_BACKUP = 750 * 1024;
type Key = "admitted" | "completed" | "record";
const closed = { additionalProperties: false } as const;
const Digest = Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" });
const Data = Type.Object(
  {
    child: SecondarySessionId,
    round: Type.Integer({ minimum: 1, maximum: 32 }),
    claim: Type.String({ minLength: 1, maxLength: 256 }),
    cwd: Type.String(),
    parentSession: Type.String(),
    files: Type.Object(
      {
        admitted: Type.Optional(Type.String()),
        completed: Type.Optional(Type.String()),
        record: Type.Optional(Type.String()),
      },
      closed,
    ),
    prompt: Type.Optional(Digest),
  },
  closed,
);
const SealedBackup = Type.Object({ data: Data, digest: Digest }, closed);
type Data = Static<typeof Data>;
type Files = Partial<Record<Key, string>>;
export interface RecoveryReview {
  proof: string;
  claim: string;
}
type Current = () => void;

const hash = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
const name = (child: ChildJournalIdentity, round: number) => {
  if (
    !Value.Check(SecondarySessionId, child.id) ||
    !Number.isInteger(round) ||
    round < 1 ||
    round > 32
  ) {
    throw new Error("Invalid interrupted child journal.");
  }
  return child.id + "." + round;
};

function scoped<T>(
  home: string,
  path: readonly string[],
  read: (dir: FileHandle) => Promise<T>,
  create = false,
) {
  return withOperatorDirectory(
    home,
    path,
    !create,
    async (dir) => {
      privateDirectory(await dir.stat({ bigint: true }));
      return read(dir);
    },
    create,
  );
}

interface Captured {
  readonly text: string;
  readonly stamp: string;
}
async function capture(
  dir: FileHandle,
  file: string,
  size: number,
): Promise<Captured | undefined> {
  const path = anchored(dir, file);
  const read = () => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const before = read();
  if (!before) return;
  const text = await readOperatorFile(dir, file, size, false, true);
  const after = read();
  if (text === undefined || !after || identity(before) !== identity(after))
    throw new Error("Interrupted child files changed.");
  return { text, stamp: identity(before) };
}
function remove(
  dir: FileHandle,
  file: string,
  exact: Captured,
  current: Current,
) {
  const path = anchored(dir, file);
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  current();
  if (!info || identity(info) !== exact.stamp)
    throw new Error("Interrupted child files changed.");
  unlinkSync(path);
}

async function checkedBackup(
  dir: FileHandle,
  child: ChildJournalIdentity,
  round: number,
) {
  const copy = await capture(dir, name(child, round) + ".json", MAX_BACKUP);
  if (!copy) return;
  const saved: unknown = JSON.parse(copy.text);
  if (
    !Value.Check(SealedBackup, saved) ||
    JSON.stringify(saved) !== copy.text ||
    saved.digest !== hash(JSON.stringify(saved.data))
  )
    throw new Error("Invalid interrupted child backup.");
  const { data } = saved;
  if (
    data.child !== child.id ||
    data.round !== round ||
    data.cwd !== child.cwd ||
    data.parentSession !== child.parentSession ||
    (data.files.admitted === undefined) !== (data.prompt === undefined) ||
    (data.files.completed !== undefined &&
      (!data.files.admitted ||
        !data.files.completed.startsWith(data.files.admitted)))
  ) {
    throw new Error("Interrupted child backup does not match its journal.");
  }
  return { data, stamp: copy.stamp };
}

async function readBackup(
  home: string,
  child: ChildJournalIdentity,
  round: number,
): Promise<Data | undefined> {
  return (await scoped(home, BACKUP, (dir) => checkedBackup(dir, child, round)))
    ?.data;
}

/** Reject sending the interrupted request, even if a prior recovery already parked it. */
export async function verifyDifferentChildPrompt(
  home: string,
  child: ChildJournalIdentity,
  round: number,
  prompt: string,
): Promise<void> {
  if ((await readBackup(home, child, round))?.prompt === hash(prompt.trim())) {
    throw new Error(
      "Supply a new prompt; the interrupted child request will not be replayed.",
    );
  }
}

async function state(home: string, child: ChildJournalIdentity, round: number) {
  const base = name(child, round);
  const work = await scoped(home, CHECKPOINT, async (dir) => ({
    claim: await capture(dir, base + ".claim", 0),
    record: await capture(dir, base + ".json", 72 * 1024),
  }));
  if (!work?.claim) throw new Error("No interrupted child claim to recover.");
  const journal = await scoped(
    home,
    [...SESSION_DIRECTORY, "children", child.id],
    async (dir) => ({
      admitted: await capture(dir, round + ".admitted.jsonl", 128 * 1024),
      completed: await capture(dir, round + ".completed.jsonl", 128 * 1024),
    }),
  );
  const copies = { ...journal, record: work.record };
  const existing = await readBackup(home, child, round);
  if (existing && existing.claim !== work.claim.stamp) {
    throw new Error(
      "This round exhausted its recovery attempt. The interrupted journal was kept.",
    );
  }
  if (
    copies.completed &&
    (!copies.admitted ||
      !copies.completed.text.startsWith(copies.admitted.text))
  ) {
    throw new Error("Interrupted completion does not match admission.");
  }
  let prompt: string | undefined;
  if (!existing && copies.admitted) {
    const admitted = await readChildJournal(home, child, round, "admitted");
    const last = admitted.messages.at(-1);
    if (last?.role !== "user" || !last.content)
      throw new Error("Invalid interrupted child admission.");
    prompt = hash(last.content.trim());
    if (copies.completed)
      await readChildJournal(home, child, round, "completed");
  }
  const files: Files = {};
  for (const key of ["admitted", "completed", "record"] as const) {
    const value = copies[key];
    if (existing && value && existing.files[key] !== value.text)
      throw new Error(
        "Interrupted child backup does not match the live files.",
      );
    if (value) files[key] = value.text;
  }
  const backup: Data = existing ?? {
    child: child.id,
    round,
    claim: work.claim.stamp,
    cwd: child.cwd,
    parentSession: child.parentSession,
    files,
    prompt,
  };
  const proof = hash(
    JSON.stringify([backup, Object.values(copies).map((copy) => copy?.stamp)]),
  );
  return {
    copies,
    backup,
    claim: work.claim,
    proof,
    existing: Boolean(existing),
  };
}

export async function reviewInterruptedChild(
  home: string,
  child: ChildJournalIdentity,
  round: number,
  prompt: string,
): Promise<RecoveryReview> {
  const review = await state(home, child, round);
  if (review.backup.prompt === hash(prompt.trim()))
    throw new Error(
      "Supply a new prompt; the interrupted child request will not be replayed.",
    );
  return { proof: review.proof, claim: review.claim.stamp };
}

async function publishBackup(
  home: string,
  child: ChildJournalIdentity,
  round: number,
  backup: Data,
  current: Current,
) {
  const text = JSON.stringify({
    data: backup,
    digest: hash(JSON.stringify(backup)),
  });
  if (Buffer.byteLength(text) > MAX_BACKUP)
    throw new Error("Interrupted child backup exceeded its limit.");
  await scoped(
    home,
    BACKUP,
    async (dir) => {
      const staging = anchored(dir, ".recovery-" + randomUUID());
      const file = await open(staging, "wx", 0o600);
      try {
        try {
          await file.writeFile(text);
          await file.sync();
        } finally {
          await file.close();
        }
        current();
        await link(staging, anchored(dir, name(child, round) + ".json"));
      } finally {
        await unlink(staging);
        await dir.sync();
      }
    },
    true,
  );
}

/** Under the exclusive writer gate: publish and verify a backup before releasing the old claim. */
export async function parkInterruptedChild(
  home: string,
  child: ChildJournalIdentity,
  round: number,
  review: RecoveryReview,
  current: Current,
): Promise<void> {
  const live = await state(home, child, round);
  if (live.proof !== review.proof || live.claim.stamp !== review.claim)
    throw new Error("The reviewed interruption changed.");
  current();
  if (!live.existing)
    await publishBackup(home, child, round, live.backup, current);
  const released = await scoped(home, BACKUP, async (backupDir) => {
    const checked = await checkedBackup(backupDir, child, round);
    if (
      !checked ||
      JSON.stringify(checked.data) !== JSON.stringify(live.backup)
    )
      throw new Error("Interrupted child backup could not be verified.");
    // A retry may have found a published copy from before its directory sync.
    await backupDir.sync();
    const base = name(child, round);
    const backupPath = anchored(backupDir, base + ".json");
    const safeToRemove = () => {
      current();
      const info = lstatSync(backupPath, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!info || identity(info) !== checked.stamp)
        throw new Error("Interrupted child backup changed.");
    };
    const { admitted, completed, record } = live.copies;
    if (admitted || completed) {
      const parked = await scoped(
        home,
        [...SESSION_DIRECTORY, "children", child.id],
        async (dir) => {
          if (completed)
            remove(dir, round + ".completed.jsonl", completed, safeToRemove);
          if (admitted)
            remove(dir, round + ".admitted.jsonl", admitted, safeToRemove);
          await dir.sync();
          return true;
        },
      );
      if (!parked)
        throw new Error("Child journal disappeared during recovery.");
    }
    return scoped(home, CHECKPOINT, async (dir) => {
      if (record) {
        remove(dir, base + ".json", record, safeToRemove);
        await dir.sync();
      }
      remove(dir, base + ".claim", live.claim, safeToRemove);
      await dir.sync();
      return true;
    });
  });
  if (!released)
    throw new Error("Interrupted child recovery storage disappeared.");
}
