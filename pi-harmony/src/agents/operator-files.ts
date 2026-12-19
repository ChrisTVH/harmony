import { constants } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function trusted(uid: bigint, mode: bigint): boolean {
  const operator = process.getuid?.();
  return (
    operator !== undefined && uid === BigInt(operator) && (mode & 0o022n) === 0n
  );
}

export function anchored(dir: FileHandle, name: string): string {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\0")
  )
    throw new Error("Invalid operator path component.");
  return `/proc/self/fd/${dir.fd}/${name}`;
}

async function directory(
  path: string,
  optional: boolean,
  allowHomeSymlink = false,
): Promise<FileHandle | undefined> {
  let fd: FileHandle;
  try {
    fd = await open(
      path,
      constants.O_RDONLY |
        constants.O_DIRECTORY |
        (allowHomeSymlink ? 0 : constants.O_NOFOLLOW),
    );
  } catch (error) {
    if (optional && isMissing(error)) return undefined;
    throw error;
  }
  try {
    const info = await fd.stat({ bigint: true });
    if (!info.isDirectory() || !trusted(info.uid, info.mode))
      throw new Error("Unsafe operator directory.");
    return fd;
  } catch (error) {
    await fd.close();
    throw error;
  }
}

export async function readOperatorFile(
  dir: FileHandle,
  name: string,
  limit: number,
  optional: boolean,
  privateFile = false,
): Promise<string | undefined> {
  let fd: FileHandle;
  try {
    fd = await open(
      anchored(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (optional && isMissing(error)) return undefined;
    throw error;
  }
  try {
    const before = await fd.stat({ bigint: true });
    if (
      !before.isFile() ||
      !trusted(before.uid, before.mode) ||
      before.nlink !== 1n ||
      (privateFile && (before.mode & 0o777n) !== 0o600n) ||
      before.size > BigInt(limit)
    ) {
      throw new Error(
        "Unsafe operator file: expected a bounded regular file owned by the operator.",
      );
    }
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await fd.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const after = await fd.stat({ bigint: true });
    if (
      offset > limit ||
      BigInt(offset) !== before.size ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      after.nlink !== 1n
    ) {
      throw new Error("Operator file changed while being read.");
    }
    const content = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, offset),
    );
    if (content.includes("\0"))
      throw new Error("Operator file contains a NUL.");
    return content;
  } finally {
    await fd.close();
  }
}

export async function withOperatorDirectory<T>(
  home: string,
  parts: readonly string[],
  optional: boolean,
  use: (dir: FileHandle) => Promise<T>,
  create = false,
): Promise<T | undefined> {
  const handles: FileHandle[] = [];
  try {
    let current = await directory(home, false, true);
    if (!current) throw new Error("Missing operator home.");
    handles.push(current);
    for (const name of parts) {
      const path = anchored(current, name);
      if (create) {
        try {
          await mkdir(path, { mode: 0o700 });
          await current.sync();
        } catch (error) {
          if (!(
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "EEXIST"
          ))
            throw error;
        }
      }
      current = await directory(path, optional);
      if (!current) return undefined;
      handles.push(current);
    }
    return await use(current);
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}
