import { spawnSync } from "node:child_process";
import { Value } from "typebox/value";
import { EntrySchema, parseStandingScope, type GrantEntry } from "./schema.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

const KEY = /^[0-9a-f]{64}$/u;
const MAX_BYTES = 32 * 1024;
const MAX_ENTRIES = 128;
interface StoredEntry extends GrantEntry {
  unreadable?: true;
}
interface GrantStore {
  has(key: string): boolean;
  save(key: string, label: string): void;
  list(): StoredEntry[];
  revoke(key: string): boolean;
}
export type GrantOperation =
  "question" | "read.text" | "list.page" | "external.read" | "terminal.exec";
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function checkDirectory(path: string, privateStore: boolean): void {
  const info = lstatSync(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & (privateStore ? 0o077 : 0o022)) !== 0
  ) {
    throw new Error(
      "Harmony permission storage must be user-owned and not shared or linked.",
    );
  }
}

function directory(home: string, create: true): string;
function directory(home: string, create: false): string | undefined;
function directory(home: string, create: boolean): string | undefined {
  if (process.platform !== "linux" || !isAbsolute(home)) {
    throw new Error(
      "Persistent Harmony permissions require a local Linux home.",
    );
  }
  try {
    if (realpathSync(home) !== home)
      throw new Error(
        "Harmony permission storage requires a physical home path.",
      );
    checkDirectory(home, false);
    let path = home;
    for (const part of [".pi", "harmony", "permissions"]) {
      path = join(path, part);
      if (create) {
        try {
          mkdirSync(path, { mode: 0o700 });
        } catch (error) {
          if (!hasCode(error, "EEXIST")) throw error;
        }
      }
      checkDirectory(path, part === "permissions");
    }
    return path;
  } catch (error) {
    if (!create && hasCode(error, "ENOENT")) return;
    throw error;
  }
}

function readEntry(path: string, key: string): GrantEntry | undefined {
  let fd: number;
  try {
    fd = openSync(
      join(path, key),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.nlink !== 1 ||
      info.size > MAX_BYTES
    ) {
      throw new Error("Invalid Harmony permission file.");
    }
    const data = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < data.length) {
      const n = readSync(fd, data, size, data.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > MAX_BYTES) throw new Error("Invalid Harmony permission file.");
    const entry: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size)),
    );
    if (
      !Value.Check(EntrySchema, entry) ||
      entry.key !== key ||
      hidden.test(entry.label)
    ) {
      throw new Error("Invalid Harmony permission file.");
    }
    return { key, label: entry.label };
  } finally {
    closeSync(fd);
  }
}

export function grantStore(home = homedir()): GrantStore {
  function listAt(path: string): StoredEntry[] {
    const entries: StoredEntry[] = [];
    const dir = opendirSync(path);
    try {
      let count = 0;
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        // Bound work even if an invalid directory contains unrelated files.
        if (++count > MAX_ENTRIES * 2)
          throw new Error("Harmony permission directory has too many entries.");
        if (!KEY.test(item.name)) continue;
        try {
          const entry = readEntry(path, item.name);
          if (entry) entries.push(entry);
        } catch {
          // Never reuse an invalid record, but don't let one record
          // block revocation of either itself or valid neighbors.
          entries.push({
            key: item.name,
            label: "Unreadable permission: " + item.name,
            unreadable: true,
          });
        }
      }
    } finally {
      dir.closeSync();
    }
    return entries.sort(
      (a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
    );
  }

  return {
    has(key: string): boolean {
      if (!KEY.test(key)) return false;
      const path = directory(home, false);
      return path !== undefined && !!readEntry(path, key);
    },
    save(key: string, label: string): void {
      if (!Value.Check(EntrySchema, { key, label }) || hidden.test(label))
        throw new Error("Invalid Harmony permission.");
      const data = JSON.stringify({ key, label });
      if (Buffer.byteLength(data) > MAX_BYTES)
        throw new Error("Harmony permission is too large to save.");
      const path = directory(home, true);
      // Linux flock attaches to the inherited directory descriptor. Keep
      // it open across the capacity check and publication; no stale lock file.
      const guard = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
      );
      try {
        const info = fstatSync(guard);
        if (
          !info.isDirectory() ||
          info.uid !== process.getuid?.() ||
          (info.mode & 0o077) !== 0
        ) {
          throw new Error("Invalid Harmony permission directory.");
        }
        const lock = spawnSync("/usr/bin/flock", ["-w", "0.15", "-x", "3"], {
          stdio: ["ignore", "ignore", "ignore", guard],
          timeout: 500,
        });
        if (lock.status !== 0)
          throw new Error(
            "Harmony permission storage is busy or coordination is unavailable.",
          );
        const directory = "/proc/self/fd/" + guard;
        if (readEntry(directory, key)) return;
        if (listAt(directory).length >= MAX_ENTRIES)
          throw new Error("Revoke a saved Harmony permission first.");
        const temp = join(directory, ".pending-" + randomUUID());
        const fd = openSync(temp, "wx", 0o600);
        try {
          try {
            writeFileSync(fd, data);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          try {
            linkSync(temp, join(directory, key));
          } finally {
            unlinkSync(temp);
          }
        } catch (error) {
          try {
            unlinkSync(temp);
          } catch (cleanup) {
            if (!hasCode(cleanup, "ENOENT")) throw cleanup;
          }
          if (!hasCode(error, "EEXIST") || !readEntry(directory, key))
            throw error;
        }
      } finally {
        closeSync(guard);
      }
    },
    list(): StoredEntry[] {
      const path = directory(home, false);
      return path ? listAt(path) : [];
    },
    revoke(key: string): boolean {
      if (!KEY.test(key)) return false;
      const path = directory(home, false);
      if (!path) return false;
      try {
        unlinkSync(join(path, key));
        return true;
      } catch (error) {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      }
    },
  };
}

export function exactGrant(
  scope: unknown,
  cwd: string,
  operation: GrantOperation,
  request: readonly unknown[],
  label: string,
): GrantEntry | undefined {
  if (scope === undefined) return;
  const { project, profile } = parseStandingScope(scope);
  if (process.platform !== "linux") return;
  try {
    const working = realpathSync(cwd);
    const root = relative(project, working);
    if (
      root === ".." ||
      root.startsWith(".." + sep) ||
      isAbsolute(root) ||
      realpathSync(project) !== project
    )
      return;
    const identity = statSync(project, { bigint: true });
    const workspace = statSync(working, { bigint: true });
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          1,
          project,
          identity.dev.toString(),
          identity.ino.toString(),
          profile,
          working,
          workspace.dev.toString(),
          workspace.ino.toString(),
          operation,
          request,
        ]),
      )
      .digest("hex");
    return {
      key,
      label:
        `${operation} · ${JSON.stringify([project, profile, working])} · ${label}`.replace(
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
          (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`,
        ),
    };
  } catch {
    return undefined;
  }
}
