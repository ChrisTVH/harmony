import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { anchored, readOperatorFile } from "../../agents/operator-files.ts";
import { HEX } from "../repl/lexical-protocol.ts";

const Key = Type.String({ pattern: HEX });
const DIRECTORY =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

export async function readCheckpointFile(
  dir: FileHandle,
  name: string,
  limit: number,
  optional: boolean,
): Promise<string | undefined> {
  const path = anchored(dir, name);
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (optional && hasCode(error, "ENOENT")) return;
    throw error;
  }
  // Existing lexical checkpoints were published as private regular files.
  if (!entry.isDirectory())
    return readOperatorFile(dir, name, limit, optional, true);

  const descriptor = await open(path, DIRECTORY);
  try {
    const metadata = await descriptor.stat();
    if (
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o777) !== 0o700
    ) {
      throw new Error("Unsafe checkpoint record directory.");
    }
    return await readOperatorFile(descriptor, "data", limit, false, true);
  } finally {
    await descriptor.close();
  }
}

export async function writeOnce(
  dir: FileHandle,
  name: string,
  value: string,
): Promise<boolean> {
  const target = anchored(dir, name);
  const temporary = anchored(dir, ".tmp-" + randomUUID());
  await mkdir(temporary, { mode: 0o700 });
  let published = false;
  try {
    const record = await open(temporary, DIRECTORY);
    try {
      const file = await open(
        anchored(record, "data"),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(value, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await record.sync();
    } finally {
      await record.close();
    }

    // A complete non-empty directory cannot replace another complete record.
    try {
      await rename(temporary, target);
    } catch (error) {
      if (hasCode(error, "EEXIST", "ENOTEMPTY", "ENOTDIR")) return false;
      throw error;
    }
    published = true;
    await dir.sync();
    return true;
  } finally {
    if (!published) await rm(temporary, { recursive: true, force: true });
  }
}

export async function loadKey(
  dir: FileHandle,
  create: boolean,
): Promise<string> {
  let key = await readCheckpointFile(dir, ".seal-key", 64, true);
  if (key === undefined && create) {
    await writeOnce(dir, ".seal-key", randomBytes(32).toString("hex"));
    key = await readCheckpointFile(dir, ".seal-key", 64, false);
  }
  if (!Value.Check(Key, key))
    throw new Error("The checkpoint seal key is unavailable.");
  return key;
}
