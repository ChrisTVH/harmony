import { createHmac, timingSafeEqual } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  digest,
  readCheckpointFile,
  writeOnce,
} from "../checkpoints/checkpoint-files.ts";
import { HEX, MAX_CHECKPOINT } from "../repl/lexical-protocol.ts";

const Seal = Type.Object(
  { payload: Type.String(), seal: Type.String({ pattern: HEX }) },
  { additionalProperties: false },
);
const LIMIT = MAX_CHECKPOINT + 4096;

export interface ContinuationRecords {
  write(stage: string, value: unknown): Promise<boolean>;
  read(stage: string, optional: boolean, expected?: string): Promise<unknown>;
  prepare(value: unknown): Promise<string>;
}

export function continuationRecords(
  dir: FileHandle,
  key: string,
  scope: string,
  id: string,
): ContinuationRecords {
  function hmac(stage: string, payload: string): string {
    return createHmac("sha256", Buffer.from(key, "hex"))
      .update(JSON.stringify([scope, id, stage, payload]))
      .digest("hex");
  }
  function encode(stage: string, value: unknown): string {
    const payload = JSON.stringify(value);
    return JSON.stringify({ payload, seal: hmac(stage, payload) });
  }
  return {
    write: (stage, value) => writeOnce(dir, stage, encode(stage, value)),
    async read(stage, optional, expected) {
      const raw = await readCheckpointFile(dir, stage, LIMIT, optional);
      if (raw === undefined) return;
      if (expected && digest(raw) !== expected)
        throw new Error("The continuation checkpoint changed.");
      const record: unknown = JSON.parse(raw);
      if (
        !Value.Check(Seal, record) ||
        !timingSafeEqual(
          Buffer.from(record.seal, "hex"),
          Buffer.from(hmac(stage, record.payload), "hex"),
        )
      )
        throw new Error("Continuation authentication failed.");
      const value: unknown = JSON.parse(record.payload);
      return value;
    },
    async prepare(value) {
      const serialized = encode("prepared", value);
      if (!(await writeOnce(dir, "prepared", serialized)))
        throw new Error("A continuation already owns this ID.");
      return digest(serialized);
    },
  };
}
