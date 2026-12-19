import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";

export type SuspendSlot = { release(): void } | "busy" | "unavailable";

function privateDirectory(path: string, uid: number): boolean {
  try {
    const stat = lstatSync(path);
    return (
      stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === 0o700
    );
  } catch {
    return false;
  }
}

/** The open file description owns the lock. Don't unlink the file: another
 * process could already have it open. A crashed process leaves no held lock. */
export function acquireSuspendSlot(): SuspendSlot {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined || !process.stdin.isTTY)
    return "unavailable";
  let fd: number | undefined;
  try {
    const terminal = fstatSync(0, { bigint: true });
    if (!terminal.isCharacterDevice()) return "unavailable";
    const runtime = "/run/user/" + uid;
    const directory = privateDirectory(runtime, uid)
      ? runtime
      : "/tmp/harmony-suspend-" + uid;
    if (directory !== runtime) {
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST")
          return "unavailable";
      }
      if (!privateDirectory(directory, uid)) return "unavailable";
    }
    const key = [terminal.dev, terminal.ino, terminal.rdev]
      .map((value) => value.toString(16))
      .join("-");
    fd = openSync(
      join(directory, "harmony-pi-suspend-" + key + ".lock"),
      constants.O_CREAT |
        constants.O_RDWR |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600
    )
      return "unavailable";
    const result = spawnSync("/usr/bin/flock", ["-n", "-E", "75", "-x", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 1000,
    });
    if (result.status !== 0)
      return result.status === 75 ? "busy" : "unavailable";
    const held = fd;
    fd = undefined;
    let released = false;
    return {
      release() {
        if (!released) {
          released = true;
          closeSync(held);
        }
      },
    };
  } catch {
    return "unavailable";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function onForegroundResume(release: () => void): () => void {
  const continued = () => {
    // /proc/self/stat: after comm, pgrp and tpgid are fields 5 and 8.
    // A bare SIGCONT or bg must not release the slot while Pi is still
    // behind another foreground job in this terminal.
    let fields: string[];
    try {
      const stat = readFileSync("/proc/self/stat", "utf8");
      fields = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/u);
    } catch {
      return;
    }
    if (fields[2] !== fields[5] || !/^[1-9][0-9]*$/u.test(fields[2] ?? ""))
      return;
    release();
  };
  process.on("SIGCONT", continued);
  return () => process.off("SIGCONT", continued);
}
