import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { open, lstat } from "node:fs/promises";
import { setImmediate as yieldThread } from "node:timers/promises";
import { basename, dirname, resolve } from "node:path";

type Manager = ExtensionContext["sessionManager"];
const PRIMARY_LIMIT = 32 * 1024 * 1024;

export function verifyPrimaryJournal(manager: Manager, durable: boolean): void {
  const file = manager.getSessionFile();
  const header = manager.getHeader();
  const uid = process.getuid?.();
  if (!file || !header || uid === undefined)
    throw new Error("This operation requires a saved primary session.");
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = fstatSync(fd, { bigint: true });
    if (
      !before.isFile() ||
      before.uid !== BigInt(uid) ||
      before.nlink !== 1n ||
      (before.mode & 0o022n) !== 0n ||
      before.size > BigInt(PRIMARY_LIMIT)
    ) {
      throw new Error("Unsafe or oversized primary session journal.");
    }
    // Compare the entire journal, not just the latest checkpoint or active leaf.
    let offset = 0;
    const disk = Buffer.alloc(Number(before.size));
    while (offset < disk.length) {
      const bytes = readSync(fd, disk, offset, disk.length - offset, offset);
      if (!bytes) break;
      offset += bytes;
    }
    const expected =
      [header, ...manager.getEntries()]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n";
    if (durable) fsyncSync(fd);
    const after = lstatSync(file, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      offset !== disk.length ||
      !disk.equals(Buffer.from(expected))
    ) {
      throw new Error(
        "The primary journal changed outside this Pi instance. Reopen the session.",
      );
    }
    if (durable) {
      const parent = openSync(
        dirname(file),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    }
  } finally {
    closeSync(fd);
  }
}

interface JournalRequirements {
  privateDirectory?: boolean;
  appendBytes?: number;
}

async function checkPrivateAncestry(
  directory: string,
  uid: bigint,
): Promise<void> {
  const chain: string[] = [];
  for (
    let current = resolve(directory);
    current !== dirname(current);
    current = dirname(current)
  )
    chain.push(current);
  for (const ancestor of chain.reverse()) {
    const info = await lstat(ancestor, { bigint: true });
    if (
      !info.isDirectory() ||
      (info.uid !== 0n && info.uid !== uid) ||
      ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n)
    ) {
      throw new Error(
        "The private REPL session path has an untrusted parent directory.",
      );
    }
  }
}

/** Code Mode verification yields between chunks and never synchronously waits for disk. */
export async function verifyJournalAsync(
  manager: Manager,
  durable: boolean,
  requirements: JournalRequirements = {},
): Promise<void> {
  const path = manager.getSessionFile(),
    header = manager.getHeader(),
    uid = process.getuid?.();
  if (!path || !header || uid === undefined)
    throw new Error("This operation requires a saved primary session.");
  const entries = [header, ...manager.getEntries()];
  const directoryPath = dirname(path);
  if (requirements.privateDirectory)
    await checkPrivateAncestry(directoryPath, BigInt(uid));
  const parent = requirements.privateDirectory
    ? await open(
        directoryPath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
    : undefined;
  try {
    if (parent) {
      const dir = await parent.stat({ bigint: true });
      if (dir.uid !== BigInt(uid) || (dir.mode & 0o777n) !== 0o700n) {
        throw new Error(
          "Code Mode REPL requires a private session directory (0700).",
        );
      }
    }
    const anchoredPath = parent
      ? `/proc/self/fd/${parent.fd}/${basename(path)}`
      : path;
    const fd = await open(
      anchoredPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await fd.stat({ bigint: true });
      if (
        !before.isFile() ||
        before.uid !== BigInt(uid) ||
        before.nlink !== 1n ||
        (before.mode & 0o022n) !== 0n ||
        before.size > BigInt(PRIMARY_LIMIT)
      ) {
        throw new Error("Unsafe or oversized primary session journal.");
      }
      if (
        Number(before.size) + (requirements.appendBytes ?? 0) >
        PRIMARY_LIMIT
      ) {
        throw new Error(
          "The new checkpoint would exceed the primary journal limit.",
        );
      }
      const disk = Buffer.alloc(Number(before.size));
      let pos = 0;
      while (pos < disk.length) {
        const { bytesRead } = await fd.read(
          disk,
          pos,
          Math.min(262_144, disk.length - pos),
          pos,
        );
        if (!bytesRead) throw new Error("Session journal was shortened.");
        pos += bytesRead;
      }
      pos = 0;
      let yielded = 0;
      for (const entry of entries) {
        const line = Buffer.from(JSON.stringify(entry) + "\n");
        if (!line.equals(disk.subarray(pos, pos + line.length)))
          throw new Error("Session journal diverged.");
        pos += line.length;
        if (pos - yielded >= 262_144) {
          yielded = pos;
          await yieldThread();
        }
      }
      if (durable) await fd.sync();
      const after = await lstat(path, { bigint: true });
      if (
        pos !== disk.length ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.ctimeNs !== after.ctimeNs ||
        before.mtimeNs !== after.mtimeNs ||
        manager.getSessionFile() !== path ||
        manager.getEntries().length + 1 !== entries.length
      ) {
        throw new Error(
          "The primary journal changed outside this verification.",
        );
      }
      if (parent) {
        const [opened, current] = await Promise.all([
          parent.stat({ bigint: true }),
          lstat(directoryPath, { bigint: true }),
        ]);
        if (
          current.dev !== opened.dev ||
          current.ino !== opened.ino ||
          current.uid !== BigInt(uid) ||
          (current.mode & 0o777n) !== 0o700n
        )
          throw new Error("The private REPL session directory changed.");
      }
      if (durable) {
        const directory =
          parent ??
          (await open(
            directoryPath,
            constants.O_RDONLY | constants.O_DIRECTORY,
          ));
        try {
          await directory.sync();
        } finally {
          if (!parent) await directory.close();
        }
      }
    } finally {
      await fd.close();
    }
  } finally {
    await parent?.close();
  }
}
