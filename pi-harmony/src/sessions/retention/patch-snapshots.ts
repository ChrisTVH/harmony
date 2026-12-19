import { spawnSync } from "node:child_process";
import { constants, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { link, mkdir, open, rmdir, type FileHandle } from "node:fs/promises";
import { anchored } from "../../agents/operator-files.ts";
import {
  ARCHIVED,
  hasLiveSessionReference,
  identity,
  NAME,
  names,
  OPEN_FLAGS,
  privateDirectory,
  privateRegular,
  removeIfUnchanged,
  sameCopy,
  statOptional,
  transcriptChunks,
  withDirectories,
} from "./files.ts";

const DIRECTORY = ".snapshots";
const JOURNAL = "journal.json";
export const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
export const SNAPSHOT_SESSION_ID = /^[A-Za-z0-9_-]{1,128}(?![\s\S])/u;

export interface PatchSnapshot {
  bytes: Buffer;
  identity: string;
}
type Current = () => boolean;

async function openDirectory(
  root: FileHandle,
  name: string,
  create: boolean,
): Promise<FileHandle | undefined> {
  const path = anchored(root, name);
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 });
      await root.sync();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  let directory: FileHandle;
  try {
    directory = await open(path, OPEN_FLAGS | constants.O_DIRECTORY);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const info = await directory.stat({ bigint: true });
    privateDirectory(info);
    if ((info.mode & 0o7777n) !== 0o700n)
      throw new Error("Unsafe Patch snapshot directory.");
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

function lockJournal(directory: FileHandle): void {
  const result = spawnSync("/usr/bin/flock", ["-n", "-x", "3"], {
    stdio: ["ignore", "ignore", "ignore", directory.fd],
  });
  if (result.status !== 0)
    throw new Error("The Patch journal is busy or cannot be verified.");
}

// A reserved sibling name cannot collide with a session ID. Only writers holding
// the session directory lock may discard an incomplete stage or its second link.
function stageName(id: string): string {
  return ".restore-" + id;
}

function safeStage(info: BigIntStats): boolean {
  return (
    info.isFile() &&
    Number(info.uid) === process.getuid?.() &&
    (info.mode & 0o7777n) === 0o600n &&
    info.size <= BigInt(MAX_SNAPSHOT_BYTES)
  );
}

function clearStage(parent: FileHandle, dir: FileHandle, id: string): void {
  const path = anchored(parent, stageName(id));
  const staged = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!staged) return;
  const published = lstatSync(anchored(dir, JOURNAL), {
    bigint: true,
    throwIfNoEntry: false,
  });
  const linked = !!published && identity(published) === identity(staged);
  if (
    !safeStage(staged) ||
    !(staged.nlink === 1n || (staged.nlink === 2n && linked)) ||
    identity(lstatSync(path, { bigint: true })) !== identity(staged)
  )
    throw new Error("Unsafe Patch restore stage.");
  unlinkSync(path);
}

async function readJournal(
  dir: FileHandle,
  parent: FileHandle,
  id: string,
): Promise<PatchSnapshot | undefined> {
  const entries = await names(dir, "", 1);
  if (entries.length === 0) return;
  if (entries[0] !== JOURNAL)
    throw new Error(
      "Unexpected Patch snapshot data. No session files were removed.",
    );
  const path = anchored(dir, JOURNAL);
  const file = await open(path, OPEN_FLAGS);
  try {
    const before = await file.stat({ bigint: true });
    const stage =
      before.nlink === 2n
        ? await statOptional(anchored(parent, stageName(id)))
        : undefined;
    const stagedLink =
      !!stage &&
      safeStage(before) &&
      before.size > 0n &&
      identity(stage) === identity(before);
    if (
      (!privateRegular(before) && !stagedLink) ||
      (before.mode & 0o7777n) !== 0o600n ||
      before.size > BigInt(MAX_SNAPSHOT_BYTES)
    ) {
      throw new Error("Unsafe Patch snapshot journal.");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of transcriptChunks(file, Number(before.size)))
      chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const after = await statOptional(path);
    const fingerprint = identity(before);
    if (
      bytes.length !== Number(before.size) ||
      !after ||
      identity(after) !== fingerprint ||
      identity(await file.stat({ bigint: true })) !== fingerprint
    )
      throw new Error("Patch snapshot journal changed.");
    return { bytes, identity: fingerprint };
  } finally {
    await file.close();
  }
}

export async function readPatchSnapshot(
  root: FileHandle,
  id: string,
): Promise<PatchSnapshot | undefined> {
  if (!SNAPSHOT_SESSION_ID.test(id)) return;
  const parent = await openDirectory(root, DIRECTORY, false);
  if (!parent) return;
  try {
    const dir = await openDirectory(parent, id, false);
    if (!dir) return;
    try {
      lockJournal(dir);
      return await readJournal(dir, parent, id);
    } finally {
      await dir.close();
    }
  } finally {
    await parent.close();
  }
}

/** Restore only the journal. A matching durable shadow is reusable after interruption. */
export async function restorePatchSnapshot(
  root: FileHandle,
  id: string,
  bytes: Buffer | undefined,
  current: Current,
): Promise<boolean> {
  if (!current()) return false;
  if (!SNAPSHOT_SESSION_ID.test(id)) return bytes === undefined;
  if (!bytes) return !(await readPatchSnapshot(root, id)) && current();
  if (!bytes.length || bytes.length > MAX_SNAPSHOT_BYTES)
    throw new Error("Invalid Patch snapshot size.");
  const parent = (await openDirectory(root, DIRECTORY, true))!;
  try {
    const dir = (await openDirectory(parent, id, true))!;
    try {
      lockJournal(dir);
      clearStage(parent, dir, id);
      const existing = await readJournal(dir, parent, id);
      if (existing) {
        await parent.sync();
        await dir.sync();
        return existing.bytes.equals(bytes) && current();
      }
      const stage = anchored(parent, stageName(id));
      const dest = await open(stage, "wx+", 0o600);
      try {
        await dest.chmod(0o600);
        await dest.writeFile(bytes);
        await dest.sync();
        const before = await dest.stat({ bigint: true });
        if (before.size !== BigInt(bytes.length) || !current()) return false;
        const verified: Buffer[] = [];
        for await (const chunk of transcriptChunks(dest, bytes.length))
          verified.push(chunk);
        const synced = await dest.stat({ bigint: true });
        if (
          !Buffer.concat(verified).equals(bytes) ||
          identity(synced) !== identity(before) ||
          !current() ||
          identity(lstatSync(stage, { bigint: true })) !== identity(synced)
        )
          return false;
        const output = anchored(dir, JOURNAL);
        try {
          await link(stage, output);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
        await dir.sync();
        clearStage(parent, dir, id);
        await parent.sync();
        const result = await statOptional(output);
        return (
          !!result &&
          privateRegular(result) &&
          sameCopy(result, synced) &&
          current()
        );
      } finally {
        try {
          const owned = await dest.stat({ bigint: true });
          const leftover = await statOptional(stage);
          if (leftover && identity(leftover) === identity(owned))
            clearStage(parent, dir, id);
        } finally {
          await dest.close();
        }
      }
    } finally {
      await dir.close();
    }
  } finally {
    await parent.close();
  }
}

export async function removePatchSnapshot(
  root: FileHandle,
  id: string,
  expected: PatchSnapshot | undefined,
  current: Current,
): Promise<boolean> {
  if (!SNAPSHOT_SESSION_ID.test(id)) return expected === undefined;
  const parent = await openDirectory(root, DIRECTORY, false);
  if (!parent) return expected === undefined;
  try {
    const dir = await openDirectory(parent, id, false);
    if (!dir) return expected === undefined;
    try {
      lockJournal(dir);
      const dirInfo = await dir.stat({ bigint: true });
      const actual = await readJournal(dir, parent, id);
      if (actual?.identity !== expected?.identity || !current()) return false;
      const pathToJournal = anchored(dir, JOURNAL);
      const prior = lstatSync(pathToJournal, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if ((prior && identity(prior)) !== actual?.identity) return false;
      clearStage(parent, dir, id);
      const normalized = lstatSync(pathToJournal, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (
        prior &&
        (!normalized ||
          !privateRegular(normalized) ||
          (prior.nlink === 2n
            ? !sameCopy(normalized, prior)
            : identity(normalized) !== identity(prior)))
      )
        return false;
      if (
        normalized &&
        (!prior ||
          !removeIfUnchanged(
            dir,
            { name: JOURNAL, source: JOURNAL, identity: identity(normalized) },
            current,
          ))
      )
        return false;
      if (actual) await dir.sync();
      const path = anchored(parent, id);
      const present = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (
        !present ||
        present.dev !== dirInfo.dev ||
        present.ino !== dirInfo.ino
      )
        return false;
      if (!current()) return false;
      await rmdir(path); // Never remove additional files if the scope changed.
      await parent.sync();
      return true;
    } finally {
      await dir.close();
    }
  } finally {
    await parent.close();
  }
}

export async function hasFamilySnapshotReference(
  root: FileHandle,
  id: string,
): Promise<boolean> {
  const families = await openDirectory(root, "archived-families", false);
  if (!families) return false;
  try {
    return !!(await statOptional(anchored(families, id + ".family.gz")));
  } finally {
    await families.close();
  }
}

/** Called only after a definitive removal and with the exclusive writer lease. */
export async function purgeUnreferencedPatchSnapshot(
  home: string,
  id: string,
): Promise<void> {
  if (!SNAPSHOT_SESSION_ID.test(id)) return;
  await withDirectories(home, false, async (root, archive) => {
    const snapshot = await readPatchSnapshot(root, id);
    if (snapshot) {
      const referenced =
        !!archive &&
        (await names(archive, ".gz")).some(
          (name) => NAME.exec(ARCHIVED.exec(name)?.[2] ?? "")?.[1] === id,
        );
      if (referenced || (await hasFamilySnapshotReference(root, id)))
        return null;
      if (await hasLiveSessionReference(root, id)) return null;
    }
    if (!(await removePatchSnapshot(root, id, snapshot, () => true)))
      throw new Error("Patch snapshot cleanup could not be verified.");
    return null;
  });
}
