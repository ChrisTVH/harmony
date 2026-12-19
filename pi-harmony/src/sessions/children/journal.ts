import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  type FileEntry,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { constants, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  anchored,
  readOperatorFile,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";

const DIRECTORY = [".pi", "harmony", "sessions", "children"];
const MAX_ROUNDS = 32;
// JSON escaping can expand a UTF-8 byte to six characters. This covers a
// full admitted prompt + answer (10 KiB raw), plus native entry metadata.
const MAX_SEGMENT_BYTES = 64 * 1024;
const MAX_FIRST_SEGMENT_BYTES = 128 * 1024; // Also holds two JSON-escaped header paths.

function segmentLimit(round: number): number {
  return round === 1 ? MAX_FIRST_SEGMENT_BYTES : MAX_SEGMENT_BYTES;
}
const MAX_PROMPT_BYTES = 2048;
const MAX_ANSWER_BYTES = 8192;

// This transport does not currently capture usage; satisfy Pi's native assistant
// entry format without presenting any of these fields as observed usage.
const NO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const closed = { additionalProperties: false } as const;
const Stamp = Type.String({
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$",
});
const Epoch = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const Id = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,96}(?![\\s\\S])" });
const ChildId = Type.String({
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}(?![\\s\\S])",
});
const Header = Type.Object(
  {
    type: Type.Literal("session"),
    version: Type.Literal(CURRENT_SESSION_VERSION),
    id: ChildId,
    timestamp: Stamp,
    cwd: Type.String(),
    parentSession: Type.String(),
  },
  closed,
);
const Entry = {
  id: Id,
  parentId: Type.Union([Id, Type.Null()]),
  timestamp: Stamp,
};
const Model = Type.Object(
  {
    ...Entry,
    type: Type.Literal("model_change"),
    provider: Type.String(),
    modelId: Type.String(),
  },
  closed,
);
const Thinking = Type.Object(
  {
    ...Entry,
    type: Type.Literal("thinking_level_change"),
    thinkingLevel: Type.String(),
  },
  closed,
);
const User = Type.Object(
  {
    ...Entry,
    type: Type.Literal("message"),
    message: Type.Object(
      { role: Type.Literal("user"), content: Type.String(), timestamp: Epoch },
      closed,
    ),
  },
  closed,
);
const Assistant = Type.Object(
  {
    ...Entry,
    type: Type.Literal("message"),
    message: Type.Object(
      {
        role: Type.Literal("assistant"),
        timestamp: Epoch,
        api: Type.Literal("openai-completions"),
        provider: Type.String(),
        model: Type.String(),
        stopReason: Type.Literal("stop"),
        content: Type.Tuple([
          Type.Object(
            { type: Type.Literal("text"), text: Type.String() },
            closed,
          ),
        ]),
        usage: Type.Object(
          {
            input: Type.Literal(0),
            output: Type.Literal(0),
            cacheRead: Type.Literal(0),
            cacheWrite: Type.Literal(0),
            totalTokens: Type.Literal(0),
            cost: Type.Object(
              {
                input: Type.Literal(0),
                output: Type.Literal(0),
                cacheRead: Type.Literal(0),
                cacheWrite: Type.Literal(0),
                total: Type.Literal(0),
              },
              closed,
            ),
          },
          closed,
        ),
      },
      closed,
    ),
  },
  closed,
);

export interface ChildJournalIdentity {
  id: string;
  cwd: string;
  parentSession: string;
  provider: string;
  model: string;
  thinking: string;
}

export type ChildJournalPhase = "admitted" | "completed";
export interface ChildJournal {
  readonly round: number;
  readonly phase: ChildJournalPhase;
  readonly digest: string;
  readonly messages: readonly {
    readonly role: "user" | "assistant";
    readonly content: string;
  }[];
}
type Current = () => void | Promise<void>;

function validateIdentity(identity: ChildJournalIdentity): void {
  if (
    !Value.Check(ChildId, identity.id) ||
    !isAbsolute(identity.cwd) ||
    !isAbsolute(identity.parentSession) ||
    [identity.cwd, identity.parentSession].some(
      (path) => path.includes("\0") || Buffer.byteLength(path) > 4096,
    ) ||
    [identity.provider, identity.model, identity.thinking].some(
      (value) =>
        !value ||
        Buffer.byteLength(value) > 256 ||
        /[\p{Cc}\p{Cf}]/u.test(value),
    )
  ) {
    throw new Error("Invalid child session identity.");
  }
}

function fileName(round: number, phase: ChildJournalPhase): string {
  if (
    !Number.isInteger(round) ||
    round < 1 ||
    round > MAX_ROUNDS ||
    (phase !== "admitted" && phase !== "completed")
  ) {
    throw new Error("Invalid child journal revision.");
  }
  return `${round}.${phase}.jsonl`;
}

function validText(text: string, maxBytes: number): boolean {
  return (
    !!text.trim() && !text.includes("\0") && Buffer.byteLength(text) <= maxBytes
  );
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function decode(
  text: string,
  identity: ChildJournalIdentity,
  round: number,
  phase: ChildJournalPhase,
): { entries: FileEntry[]; journal: ChildJournal } {
  const lines = text.split("\n");
  if (
    lines.pop() !== "" ||
    lines.length !== 3 + 2 * round - Number(phase === "admitted")
  ) {
    throw new Error("Invalid child journal turn structure.");
  }
  const values: unknown[] = lines.map((line) => {
    const entry: unknown = JSON.parse(line);
    if (JSON.stringify(entry) !== line)
      throw new Error("Noncanonical child journal entry.");
    return entry;
  });
  const [header, model, thinking, ...turns] = values;
  if (
    !Value.Check(Header, header) ||
    header.id !== identity.id ||
    header.cwd !== identity.cwd ||
    header.parentSession !== identity.parentSession ||
    !Value.Check(Model, model) ||
    model.provider !== identity.provider ||
    model.modelId !== identity.model ||
    model.parentId !== null ||
    !Value.Check(Thinking, thinking) ||
    thinking.thinkingLevel !== identity.thinking ||
    thinking.parentId !== model.id ||
    thinking.id === model.id
  ) {
    throw new Error(
      "Child journal does not match its parent, workspace or worker pin.",
    );
  }
  const entries: FileEntry[] = [header, model, thinking];
  const ids = new Set([model.id, thinking.id]);
  const messages: ChildJournal["messages"][number][] = [];
  let parent = thinking.id;
  for (const [index, turn] of turns.entries()) {
    let entry: Static<typeof User> | Static<typeof Assistant>;
    if (index % 2 === 0) {
      if (
        !Value.Check(User, turn) ||
        !validText(turn.message.content, MAX_PROMPT_BYTES)
      ) {
        throw new Error("Invalid child journal prompt.");
      }
      entry = turn;
      messages.push({ role: "user", content: turn.message.content });
    } else {
      if (
        !Value.Check(Assistant, turn) ||
        turn.message.provider !== identity.provider ||
        turn.message.model !== identity.model ||
        !validText(turn.message.content[0].text, MAX_ANSWER_BYTES)
      ) {
        throw new Error("Invalid child journal answer.");
      }
      entry = turn;
      messages.push({
        role: "assistant",
        content: turn.message.content[0].text,
      });
    }
    // User/Assistant variant was checked above; validate the linear leaf chain before hydration.
    if (entry.parentId !== parent || ids.has(entry.id))
      throw new Error("Child journal history is not linear.");
    ids.add(entry.id);
    parent = entry.id;
    entries.push(entry);
  }
  return { entries, journal: { round, phase, digest: digest(text), messages } };
}

async function useDirectory<T>(
  home: string,
  identity: ChildJournalIdentity,
  create: boolean,
  use: (dir: FileHandle) => Promise<T>,
): Promise<T> {
  validateIdentity(identity);
  const result = await withOperatorDirectory(
    home,
    [...DIRECTORY, identity.id],
    false,
    async (dir) => {
      if (((await dir.stat({ bigint: true })).mode & 0o777n) !== 0o700n)
        throw new Error("Child journal directory is not private.");
      return { value: await use(dir) };
    },
    create,
  );
  if (!result) throw new Error("Child journal directory is unavailable.");
  return result.value;
}

function decodeSegments(
  segments: readonly string[],
  identity: ChildJournalIdentity,
  phase: ChildJournalPhase,
) {
  const round = segments.length;
  fileName(round, phase);
  for (const [index, text] of segments.entries()) {
    const current = index + 1;
    const progress = current === round ? phase : "completed";
    const expectedLines =
      (current === 1 ? 3 : 0) + (progress === "completed" ? 2 : 1);
    if (
      Buffer.byteLength(text) > segmentLimit(current) ||
      !text.endsWith("\n") ||
      text.split("\n").length !== expectedLines + 1
    ) {
      throw new Error("Invalid child journal segment.");
    }
  }
  // Only the first segment has the native Pi header and pin markers. Each
  // later segment has just the next user message and optional assistant reply.
  return decode(segments.join(""), identity, round, phase);
}

/** Validate exact completed segment bytes without materializing an archive on disk. */
export function verifyChildJournalSegments(
  identity: ChildJournalIdentity,
  segments: readonly Buffer[],
): ChildJournal {
  validateIdentity(identity);
  fileName(segments.length, "completed");
  const decoded = segments.map((bytes, index) => {
    if (!Buffer.isBuffer(bytes) || bytes.length > segmentLimit(index + 1))
      throw new Error("Child journal segment exceeds its byte limit.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  });
  return decodeSegments(decoded, identity, "completed").journal;
}

/** Validate a native journal without consulting a worker or returning its messages. */
export async function inspectChildJournalDirectory(
  dir: FileHandle,
  id: string,
  names: readonly string[],
): Promise<{ cwd: string; parentSession: string }> {
  if (!names.length || names.length > MAX_ROUNDS * 2)
    throw new Error("Invalid child journal inventory.");
  const remaining = new Set(names);
  const full: string[] = [];
  let found: ChildJournalIdentity | undefined;
  let latestPhase: ChildJournalPhase = "admitted";
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const admittedName = fileName(round, "admitted"),
      completedName = fileName(round, "completed");
    if (!remaining.delete(admittedName)) break;
    const admitted = await readOperatorFile(
      dir,
      admittedName,
      segmentLimit(round),
      false,
      true,
    );
    if (
      !admitted?.endsWith("\n") ||
      admitted.split("\n").length !== (round === 1 ? 5 : 2)
    ) {
      throw new Error("Invalid admitted segment.");
    }
    if (!found) {
      const [header, model, thinking] = admitted
        .split("\n", 3)
        .map((line) => JSON.parse(line));
      if (
        !Value.Check(Header, header) ||
        !Value.Check(Model, model) ||
        !Value.Check(Thinking, thinking)
      ) {
        throw new Error("Invalid child journal pin.");
      }
      found = {
        id,
        cwd: header.cwd,
        parentSession: header.parentSession,
        provider: model.provider,
        model: model.modelId,
        thinking: thinking.thinkingLevel,
      };
      validateIdentity(found);
    }
    const completed = remaining.delete(completedName)
      ? await readOperatorFile(
          dir,
          completedName,
          segmentLimit(round),
          false,
          true,
        )
      : undefined;
    if (
      completed !== undefined &&
      (!completed.startsWith(admitted) || completed.length <= admitted.length)
    ) {
      throw new Error("Completed segment does not match admission.");
    }
    latestPhase = completed === undefined ? "admitted" : "completed";
    full.push(completed ?? admitted);
    if (latestPhase === "admitted") break;
  }
  if (!found || remaining.size)
    throw new Error("Incomplete child journal inventory.");
  decodeSegments(full, found, latestPhase);
  return { cwd: found.cwd, parentSession: found.parentSession };
}

async function read(
  dir: FileHandle,
  identity: ChildJournalIdentity,
  round: number,
  phase: ChildJournalPhase,
) {
  fileName(round, phase);
  const segments: string[] = [];
  for (let current = 1; current <= round; current++) {
    const progress = current === round ? phase : "completed";
    const text = await readOperatorFile(
      dir,
      fileName(current, progress),
      segmentLimit(current),
      false,
      true,
    );
    if (text === undefined) throw new Error("Missing child journal segment.");
    segments.push(text);
  }
  return decodeSegments(segments, identity, phase);
}

function snapshot(
  manager: SessionManager,
  round: number,
  phase: ChildJournalPhase,
): { projection: string; segment: string } {
  const header = manager.getHeader();
  if (!header) throw new Error("Child journal lacks a session header.");
  const lines = [header, ...manager.getEntries()].map(
    (entry) => JSON.stringify(entry) + "\n",
  );
  const projection = lines.join("");
  const segment =
    round === 1
      ? projection
      : lines.slice(phase === "completed" ? -2 : -1).join("");
  return { projection, segment };
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function publish(
  dir: FileHandle,
  round: number,
  phase: ChildJournalPhase,
  text: string,
  verify: Current,
): Promise<void> {
  const name = fileName(round, phase);
  const limit = segmentLimit(round);
  if (Buffer.byteLength(text) > limit)
    throw new Error("Child journal segment exceeds its byte limit.");
  const output = anchored(dir, name);
  // The parent authenticates a completed projection only after this returns.
  // If interrupted before then, a partial or unacknowledged segment is never
  // eligible for provider context. O_EXCL keeps cross-process retries closed.
  await verify();
  const file = await open(
    output,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  let owned: BigIntStats | undefined;
  try {
    owned = await file.stat({ bigint: true });
    await file.chmod(0o600);
    await file.writeFile(text, "utf8");
    await file.sync();
    await dir.sync();
    await verify();
    if (
      !sameFile(owned, await lstat(output, { bigint: true })) ||
      (await readOperatorFile(dir, name, limit, false, true)) !== text
    ) {
      throw new Error("The child segment changed during publication.");
    }
    await file.close();
  } catch (error) {
    // If identity or removal is uncertain, leave the unused, unauthenticated
    // segment in place. Never remove a replacement or mask the primary error.
    await file.close().catch(() => {});
    if (owned) {
      try {
        // Do not yield between checking file identity and removing it.
        if (sameFile(owned, lstatSync(output, { bigint: true }))) {
          unlinkSync(output);
          await dir.sync();
        }
      } catch {
        /* No parent acknowledgment can be written after this failure. */
      }
    }
    throw error;
  }
}

export function readChildJournal(
  home: string,
  identity: ChildJournalIdentity,
  round: number,
  phase: ChildJournalPhase,
): Promise<ChildJournal> {
  return useDirectory(
    home,
    identity,
    false,
    async (dir) => (await read(dir, identity, round, phase)).journal,
  );
}

export function admitChildTurn(
  home: string,
  identity: ChildJournalIdentity,
  round: number,
  prompt: string,
  previous?: ChildJournal,
  assertCurrent: Current = () => {},
): Promise<ChildJournal> {
  fileName(round, "admitted");
  if (
    !validText(prompt, MAX_PROMPT_BYTES) ||
    (round === 1
      ? previous !== undefined
      : !previous ||
        previous.round !== round - 1 ||
        previous.phase !== "completed")
  ) {
    throw new Error("Invalid next child turn.");
  }
  return useDirectory(home, identity, round === 1, async (dir) => {
    const current = async () => {
      await assertCurrent();
      if (!previous) return;
      const prior = await read(dir, identity, previous.round, "completed");
      if (prior.journal.digest !== previous.digest)
        throw new Error(
          "The completed child journal changed before admission.",
        );
      return prior.entries;
    };
    const entries = await current();
    const manager = SessionManager.inMemory(
      identity.cwd,
      { id: identity.id, parentSession: identity.parentSession },
      entries,
    );
    if (!entries) {
      manager.appendModelChange(identity.provider, identity.model);
      manager.appendThinkingLevelChange(identity.thinking);
    }
    manager.appendMessage({
      role: "user",
      content: prompt,
      timestamp: Date.now(),
    });
    const { projection, segment } = snapshot(manager, round, "admitted");
    const { journal } = decode(projection, identity, round, "admitted");
    await publish(dir, round, "admitted", segment, async () => {
      await current();
      await assertCurrent();
    });
    return journal;
  });
}

export function completeChildTurn(
  home: string,
  identity: ChildJournalIdentity,
  admitted: ChildJournal,
  answer: string,
  assertCurrent: Current = () => {},
): Promise<ChildJournal> {
  if (admitted.phase !== "admitted" || !validText(answer, MAX_ANSWER_BYTES))
    throw new Error("Invalid completed child turn.");
  const round = admitted.round;
  return useDirectory(home, identity, false, async (dir) => {
    const current = async () => {
      await assertCurrent();
      const record = await read(dir, identity, round, "admitted");
      if (record.journal.digest !== admitted.digest)
        throw new Error(
          "The admitted child journal changed before completion.",
        );
      return record.entries;
    };
    const manager = SessionManager.inMemory(
      identity.cwd,
      undefined,
      await current(),
    );
    manager.appendMessage({
      role: "assistant",
      api: "openai-completions",
      provider: identity.provider,
      model: identity.model,
      content: [{ type: "text", text: answer }],
      usage: NO_USAGE,
      stopReason: "stop",
      timestamp: Date.now(),
    });
    const { projection, segment } = snapshot(manager, round, "completed");
    const { journal } = decode(projection, identity, round, "completed");
    await publish(dir, round, "completed", segment, async () => {
      await current();
      await assertCurrent();
    });
    return journal;
  });
}
