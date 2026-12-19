import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { CodemodeStoreWrites } from "@earendil-works/pi-codemode";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { verifyJournalAsync } from "../../agents/primary/session-journal.ts";
import { physicalDestination } from "../../interaction/delivery.ts";
import {
  publishReplCheckpoint,
  type CheckpointStatus,
} from "../checkpoints/checkpoint.ts";

const ENTRY = "harmony-codemode-data-v1";
const Key = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const Record = Type.Object(
  {
    scope: Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" }),
    values: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false },
);
type Context = Pick<ExtensionContext, "cwd" | "sessionManager"> & {
  readonly model?: unknown;
};

function json(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value))
    return value.length <= 512 && value.every((item) => json(item, depth + 1));
  return (
    !!value &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null) &&
    Object.keys(value).length <= 512 &&
    Object.entries(value).every(
      ([key, item]) =>
        key !== "__proto__" &&
        key !== "prototype" &&
        key !== "constructor" &&
        json(item, depth + 1),
    )
  );
}

function validated(values: Record<string, unknown>): Record<string, unknown> {
  if (
    Object.keys(values).length > 32 ||
    !Object.entries(values).every(
      ([key, value]) =>
        Key.test(key) &&
        key !== "constructor" &&
        key !== "prototype" &&
        json(value),
    ) ||
    Buffer.byteLength(JSON.stringify(values)) > 16_384
  )
    throw new Error("Code Mode REPL data exceeds its JSON budget.");
  return values;
}

export function applyReplWrites(
  before: Record<string, unknown>,
  patch: CodemodeStoreWrites,
): Record<string, unknown> {
  const next = new Map(Object.entries(before));
  for (const key of patch.delete) {
    if (!Key.test(key)) throw new Error("Invalid Code Mode REPL key.");
    next.delete(key);
  }
  for (const [key, value] of Object.entries(patch.set)) next.set(key, value);
  return validated(Object.fromEntries(next));
}

export interface ReplCell {
  values: Record<string, unknown>;
  save(patch: CodemodeStoreWrites): Promise<CheckpointStatus>;
}

export async function openReplCell(
  pi: Pick<ExtensionAPI, "appendEntry">,
  ctx: Context,
  ruleRevision: string | undefined,
  check: () => void,
): Promise<ReplCell> {
  check();
  const model = physicalDestination(ctx.model);
  const path = ctx.sessionManager.getSessionFile();
  const leaf = ctx.sessionManager.getLeafId();
  if (!model || !path || !leaf || !ruleRevision)
    throw new Error(
      "Code Mode REPL needs a verified model, profile and saved session.",
    );
  const cwd = realpathSync(ctx.cwd);
  const stat = statSync(cwd, { bigint: true });
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        ctx.sessionManager.getSessionId(),
        path,
        cwd,
        String(stat.dev),
        String(stat.ino),
        model,
        ruleRevision,
      ]),
    )
    .digest("hex");
  const validateLeaf = (): void => {
    check();
    if (ctx.sessionManager.getLeafId() !== leaf)
      throw new Error("The active history changed during this REPL cell.");
  };
  await verifyJournalAsync(ctx.sessionManager, false, {
    privateDirectory: true,
  });
  validateLeaf();
  let values: Record<string, unknown> = {};
  for (const entry of ctx.sessionManager.getBranch().toReversed()) {
    if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
    if (!Value.Check(Record, entry.data))
      throw new Error("Invalid Code Mode REPL journal entry.");
    if (entry.data.scope !== scope) continue;
    values = validated(entry.data.values);
    break;
  }
  return {
    values,
    async save(patch) {
      validateLeaf();
      if (!Object.keys(patch.set).length && !patch.delete.length)
        return "unchanged";
      const next = applyReplWrites(values, patch);
      return publishReplCheckpoint(
        pi,
        ctx.sessionManager,
        ENTRY,
        { scope, values: next },
        validateLeaf,
        check,
        true,
      );
    },
  };
}
