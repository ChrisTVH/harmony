import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  readOperatorFile,
  withOperatorDirectory,
} from "../agents/operator-files.ts";
import { isAgentId } from "../agents/definitions/definition.ts";

const LIMIT = 8192;
const GLOBAL_SKILL_COMPONENTS = [".pi", "harmony", "agents", "skills"] as const;

export function globalSkillRoot(home = homedir()): string {
  return join(home, ...GLOBAL_SKILL_COMPONENTS);
}

async function checkedDirectory(home: string, id?: string): Promise<string> {
  const owner = process.getuid?.();
  let dir = home;
  for (const component of [
    "",
    ...GLOBAL_SKILL_COMPONENTS,
    ...(id === undefined ? [] : [id]),
  ]) {
    dir = join(dir, component);
    const info = await lstat(dir);
    if (
      !info.isDirectory() ||
      info.uid !== owner ||
      (info.mode & 0o022) !== 0
    ) {
      throw new Error(
        "Harmony skills must be stored in operator-owned directories without shared write access.",
      );
    }
  }
  if ((await realpath(dir)) !== dir)
    throw new Error("Harmony skill directories cannot be symlinks.");
  return dir;
}

export async function listSkillIds(home = homedir()): Promise<string[]> {
  const ids: string[] = [];
  try {
    const entries = await opendir(await checkedDirectory(home));
    let inspected = 0;
    for await (const entry of entries) {
      if (++inspected > 512 || ids.length >= 128) break;
      if (entry.isDirectory() && isAgentId(entry.name)) ids.push(entry.name);
    }
  } catch {
    return [];
  }
  return ids.sort();
}

export async function loadSkill(id: string, home = homedir()): Promise<string> {
  if (!isAgentId(id)) throw new Error("Invalid Harmony skill ID.");
  const owner = process.getuid?.();
  const dir = await checkedDirectory(home, id);
  const file = await open(
    join(dir, "SKILL.md"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== owner ||
      info.nlink !== 1 ||
      (info.mode & 0o022) !== 0 ||
      info.size > LIMIT
    ) {
      throw new Error("Harmony requires a bounded operator-owned SKILL.md.");
    }
    const bytes = Buffer.alloc(LIMIT + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        total,
        bytes.length - total,
        total,
      );
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > LIMIT) throw new Error("Harmony skill exceeds the size limit.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, total),
    );
    if (!text.trim() || text.includes("\0"))
      throw new Error("Harmony skill must contain plain UTF-8 instructions.");
    return text;
  } finally {
    await file.close();
  }
}

/** Linux secondary route: walk pinned, operator-owned directory handles. */
export async function loadScopedSkill(
  id: string,
  home: string,
): Promise<string> {
  if (!isAgentId(id)) throw new Error("Invalid Harmony skill ID.");
  const text = await withOperatorDirectory(
    home,
    [...GLOBAL_SKILL_COMPONENTS, id],
    false,
    (dir) => readOperatorFile(dir, "SKILL.md", LIMIT, false),
  );
  if (!text?.trim())
    throw new Error("Harmony skill must contain plain UTF-8 instructions.");
  return text;
}
