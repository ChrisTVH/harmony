import { createHash, randomUUID } from "node:crypto";
import { lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { link, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import {
  decodeFamilyBundle,
  encodeFamilyBundle,
  snapshotMemberKey,
  type FamilyBundle,
} from "./bundle.ts";
import {
  readFamilyInventory,
  verifyFamilyInventoryBytes,
  type FamilyInventory,
} from "./inventory.ts";
import type { RetentionActive } from "../retention/archive.ts";
import {
  ARCHIVED,
  hasLiveSessionReference,
  decodeTranscriptHeader,
  identity,
  NAME,
  names,
  OPEN_FLAGS,
  privateDirectory,
  restorableSessionHeader,
  SESSION_ID_INPUT,
  statOptional,
  withDirectories,
} from "../retention/files.ts";
import { SESSION_DIRECTORY } from "../retention/lock.ts";
import { removeLibraryMetadata } from "../library.ts";
import {
  purgeUnreferencedPatchSnapshot,
  readPatchSnapshot,
  removePatchSnapshot,
  restorePatchSnapshot,
  type PatchSnapshot,
} from "../retention/patch-snapshots.ts";

const ARCHIVE_DIRECTORY = [...SESSION_DIRECTORY, "archived-families"];
const MAX_MEMBER = 32 * 1024 * 1024;
const MAX_COMPRESSED = 48 * 1024 * 1024;
const SUFFIX = ".family.gz";
export const MAX_ARCHIVED_FAMILIES = 128;
export class FamilyArchiveQuotaReached extends Error {}

export interface FamilyReview {
  readonly id: string;
  readonly cwd: string;
  readonly parentName: string;
  readonly children: number;
  readonly files: number;
  readonly proof: string;
}
type Result = "done" | "partial" | "changed";
type Current = () => boolean;
interface MemberFile {
  bytes: Buffer;
  identity: string;
}

const digest = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");
const archiveName = (id: string): string => {
  if (!SESSION_ID_INPUT.test(id)) throw new Error("Invalid family ID.");
  return id + SUFFIX;
};

async function scoped<T>(
  home: string,
  parts: readonly string[],
  create: boolean,
  callback: (dir: FileHandle) => Promise<T>,
): Promise<T | undefined> {
  return withOperatorDirectory(
    home,
    parts,
    !create,
    async (dir) => {
      privateDirectory(await dir.stat({ bigint: true }));
      return callback(dir);
    },
    create,
  );
}

function memberLocation(key: string): { parts: string[]; name: string } {
  const parts = key.split("/");
  if (parts[0] === "parent" && parts.length === 2 && NAME.test(parts[1]!)) {
    return { parts: SESSION_DIRECTORY, name: parts[1]! };
  }
  const child =
    "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
  const round = "(?:[1-9]|[12][0-9]|3[0-2])";
  if (
    parts.length === 2 &&
    parts[0] === "secondary" &&
    new RegExp("^" + child + "\\." + round + "\\.(?:json|claim)$", "u").test(
      parts[1]!,
    )
  ) {
    return { parts: [...SESSION_DIRECTORY, "secondary"], name: parts[1]! };
  }
  if (
    parts.length === 3 &&
    parts[0] === "children" &&
    new RegExp("^" + child + "$", "u").test(parts[1]!) &&
    new RegExp("^" + round + "\\.(?:admitted|completed)\\.jsonl$", "u").test(
      parts[2]!,
    )
  ) {
    return {
      parts: [...SESSION_DIRECTORY, "children", parts[1]!],
      name: parts[2]!,
    };
  }
  throw new Error("Invalid family member path.");
}

async function bytesAt(
  dir: FileHandle,
  name: string,
  max: number,
  privateOnly: boolean,
): Promise<MemberFile | undefined> {
  const path = anchored(dir, name);
  const file = await open(path, OPEN_FLAGS).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (!file) return;
  try {
    const before = await file.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      Number(before.uid) !== process.getuid?.() ||
      (before.mode & 0o022n) !== 0n ||
      (privateOnly && (before.mode & 0o777n) !== 0o600n) ||
      before.size > BigInt(max)
    )
      throw new Error("Unsafe family file.");
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0) throw new Error("A family file changed.");
      offset += bytesRead;
    }
    const after = await statOptional(path);
    if (
      !after ||
      identity(after) !== identity(before) ||
      identity(await file.stat({ bigint: true })) !== identity(before)
    ) {
      throw new Error("A family file changed.");
    }
    return { bytes, identity: identity(before) };
  } finally {
    await file.close();
  }
}

async function createPrivate(
  dir: FileHandle,
  name: string,
  bytes: Buffer,
  current: Current,
): Promise<string> {
  if (!current())
    throw new Error("The session operation is no longer current.");
  const path = anchored(dir, name);
  const tempName = ".family-stage-" + randomUUID();
  const temp = anchored(dir, tempName);
  const file = await open(temp, "wx", 0o600);
  let owned: BigIntStats | undefined;
  let published = false;
  const removeOwn = (candidate: string) => {
    const actual = lstatSync(candidate, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (owned && actual?.dev === owned.dev && actual.ino === owned.ino)
      unlinkSync(candidate);
  };
  try {
    owned = await file.stat({ bigint: true });
    await file.chmod(0o600);
    await file.writeFile(bytes);
    await file.sync();
    const staged = await bytesAt(dir, tempName, bytes.length, true);
    if (
      !current() ||
      !staged?.bytes.equals(bytes) ||
      staged.identity !== identity(await file.stat({ bigint: true }))
    ) {
      throw new Error("The staged family file could not be verified.");
    }
    // Never expose a half-written Pi transcript or replace an existing file.
    await link(temp, path);
    published = true;
    removeOwn(temp);
    await dir.sync();
    const readback = await bytesAt(dir, name, bytes.length, true);
    if (
      !current() ||
      !readback?.bytes.equals(bytes) ||
      readback.identity !== identity(await file.stat({ bigint: true }))
    ) {
      throw new Error("The published family file could not be verified.");
    }
    return readback.identity;
  } catch (error) {
    try {
      if (published) removeOwn(path);
      removeOwn(temp);
      await dir.sync();
    } catch {
      /* Preserve any other inode and the original error. */
    }
    throw error;
  } finally {
    await file.close();
  }
}

function removeAt(
  dir: FileHandle,
  name: string,
  fingerprint: string,
  current: Current,
): boolean {
  const path = anchored(dir, name);
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!current() || !info || identity(info) !== fingerprint) return false;
  unlinkSync(path);
  return true;
}

function bundleFrom(
  inventory: FamilyInventory,
  snapshot: PatchSnapshot | undefined,
): FamilyBundle {
  const members = inventory.files.map(({ key, bytes }) => ({
    key: key === inventory.parentName ? "parent/" + key : key,
    bytes,
  }));
  if (snapshot)
    members.push({
      key: snapshotMemberKey(inventory.id),
      bytes: snapshot.bytes,
    });
  return {
    id: inventory.id,
    cwd: inventory.cwd,
    parentName: inventory.parentName,
    members,
  };
}

function isChildMember(bundle: FamilyBundle, key: string): boolean {
  return !key.startsWith("parent/") && key !== snapshotMemberKey(bundle.id);
}

function snapshotBytes(bundle: FamilyBundle): Buffer | undefined {
  return bundle.members.find(
    (file) => file.key === snapshotMemberKey(bundle.id),
  )?.bytes;
}
function reviewOf(bundle: FamilyBundle, proof: string): FamilyReview {
  return {
    id: bundle.id,
    cwd: bundle.cwd,
    parentName: bundle.parentName,
    children: new Set(
      bundle.members
        .filter((file) => file.key.startsWith("children/"))
        .map((file) => file.key.split("/")[1]),
    ).size,
    files: bundle.members.length,
    proof,
  };
}
function sameReview(a: FamilyReview, b: FamilyReview): boolean {
  return (
    a.id === b.id &&
    a.cwd === b.cwd &&
    a.parentName === b.parentName &&
    a.proof === b.proof &&
    a.children === b.children &&
    a.files === b.files
  );
}

async function original(
  home: string,
  cwd: string,
  id: string,
  active: RetentionActive,
) {
  if (active.id === id) return;
  archiveName(id);
  const candidate = await withDirectories(
    home,
    false,
    async (root, archived) => {
      const list = (await names(root, ".jsonl")).filter(
        (name) => NAME.exec(name)?.[1] === id,
      );
      if (
        list.length !== 1 ||
        list[0] === active.filename ||
        (await hasLiveSessionReference(root, id, list[0]))
      )
        return null;
      if (
        archived &&
        (await names(archived, ".gz")).some(
          (name) => NAME.exec(ARCHIVED.exec(name)?.[2] ?? "")?.[1] === id,
        )
      ) {
        throw new Error("This session also has a standalone archive.");
      }
      return list[0];
    },
  );
  if (!candidate) return;
  const inventory = await readFamilyInventory(home, candidate, cwd);
  const snapshot =
    (await withDirectories(
      home,
      false,
      async (root) => (await readPatchSnapshot(root, id)) ?? null,
    )) ?? undefined;
  const bundle = bundleFrom(inventory, snapshot);
  const evidence = inventory.files.map((file) => [
    file.key,
    file.identity,
    digest(file.bytes),
  ]);
  if (snapshot)
    evidence.push([
      snapshotMemberKey(id),
      snapshot.identity,
      digest(snapshot.bytes),
    ]);
  const proof = digest(Buffer.from(JSON.stringify(evidence)));
  return { bundle, inventory, snapshot, review: reviewOf(bundle, proof) };
}

async function stored(
  home: string,
  cwd: string,
  id: string,
  active: RetentionActive,
  resumeRestore = false,
) {
  if (active.id === id) return;
  const name = archiveName(id);
  const layout = await withDirectories(home, false, async (root, archived) => ({
    live: (await names(root, ".jsonl")).filter(
      (file) => NAME.exec(file)?.[1] === id,
    ),
    standalone:
      !!archived &&
      (await names(archived, ".gz")).some(
        (file) => NAME.exec(ARCHIVED.exec(file)?.[2] ?? "")?.[1] === id,
      ),
  }));
  if (
    (await withDirectories(home, false, (root) =>
      hasLiveSessionReference(root, id, layout.live[0]),
    )) ||
    layout.standalone ||
    layout.live.length > 1 ||
    (layout.live.length && !resumeRestore)
  )
    return;
  const source = await scoped(home, ARCHIVE_DIRECTORY, false, (dir) =>
    bytesAt(dir, name, MAX_COMPRESSED, true),
  );
  if (!source) return;
  const bundle = await decodeFamilyBundle(source.bytes);
  const parent = bundle.members.find(
    (file) => file.key === "parent/" + bundle.parentName,
  );
  if (
    !parent ||
    bundle.id !== id ||
    bundle.cwd !== cwd ||
    bundle.parentName === active.filename ||
    !restorableSessionHeader(
      decodeTranscriptHeader(parent.bytes),
      bundle.parentName,
      cwd,
    )
  ) {
    throw new Error("Family archive does not match this workspace.");
  }
  const verified = verifyFamilyInventoryBytes(
    bundle.members
      .filter((file) => file.key !== snapshotMemberKey(id))
      .map((file) => ({
        key: file.key.startsWith("parent/") ? bundle.parentName : file.key,
        bytes: file.bytes,
      })),
    join(home, ...SESSION_DIRECTORY, bundle.parentName),
    cwd,
  );
  if (
    verified.id !== id ||
    verified.cwd !== cwd ||
    verified.parentName !== bundle.parentName
  ) {
    throw new Error("Family membership could not be verified.");
  }
  // A prior restore can have durably published the parent before removing the
  // archive. Only restore may finalize this state, and only for an exact copy.
  let published: Awaited<ReturnType<typeof original>>;
  if (layout.live.length) {
    if (layout.live[0] !== bundle.parentName) return;
    published = await original(home, cwd, id, active);
    if (!published || !sameBundle(bundle, published.bundle)) return;
  }
  const journal = await withDirectories(
    home,
    false,
    async (root) => (await readPatchSnapshot(root, id)) ?? null,
  );
  if (journal && snapshotBytes(bundle)?.equals(journal.bytes) !== true) {
    throw new Error(
      "A Patch snapshot journal conflicts with its family archive.",
    );
  }
  const proof = digest(
    Buffer.from(
      JSON.stringify([digest(source.bytes), published?.review.proof]),
    ),
  );
  const review = reviewOf(bundle, proof);
  if (review.children === 0) throw new Error("Family archive has no children.");
  return { bundle, review, source, name, published };
}

export async function reviewFamilyArchive(
  home: string,
  cwd: string,
  id: string,
  active: RetentionActive,
): Promise<FamilyReview | undefined> {
  return (await original(home, cwd, id, active))?.review;
}

export async function reviewInactiveFamily(
  home: string,
  cwd: string,
  id: string,
  active: RetentionActive,
  inactiveSince: number,
  quotaFull: boolean,
): Promise<{ review?: FamilyReview; blockedByQuota: boolean }> {
  const candidate = await original(home, cwd, id, active);
  if (
    !candidate ||
    candidate.inventory.files.some((file) => file.mtimeMs > inactiveSince)
  )
    return { blockedByQuota: false };
  if (quotaFull) {
    const copy = await scoped(home, ARCHIVE_DIRECTORY, false, async (dir) => {
      const source = await bytesAt(dir, archiveName(id), MAX_COMPRESSED, true);
      return (
        source &&
        sameBundle(candidate.bundle, await decodeFamilyBundle(source.bytes))
      );
    });
    if (!copy) return { blockedByQuota: true };
  }
  return { review: candidate.review, blockedByQuota: false };
}

async function archiveCount(dir: FileHandle): Promise<number> {
  return (await names(dir, SUFFIX)).length;
}

export async function familyArchiveAtQuota(home: string): Promise<boolean> {
  return (
    ((await scoped(home, ARCHIVE_DIRECTORY, false, archiveCount)) ?? 0) >=
    MAX_ARCHIVED_FAMILIES
  );
}
export async function reviewStoredFamily(
  home: string,
  cwd: string,
  id: string,
  active: RetentionActive,
  resumeRestore = false,
): Promise<FamilyReview | undefined> {
  return (await stored(home, cwd, id, active, resumeRestore))?.review;
}

function sameBundle(a: FamilyBundle, b: FamilyBundle): boolean {
  const entries = new Map(b.members.map((file) => [file.key, file.bytes]));
  return (
    a.id === b.id &&
    a.cwd === b.cwd &&
    a.parentName === b.parentName &&
    a.members.length === entries.size &&
    a.members.every(
      (file) => entries.get(file.key)?.equals(file.bytes) === true,
    )
  );
}

async function checkShadowScope(
  home: string,
  bundle: FamilyBundle,
): Promise<void> {
  const groups = new Map<string, Set<string>>();
  const checkpoints = new Set<string>();
  for (const file of bundle.members) {
    const [kind, id, name] = file.key.split("/");
    if (kind === "children" && id && name) {
      const expected = groups.get(id) ?? new Set<string>();
      expected.add(name);
      groups.set(id, expected);
    } else if (kind === "secondary" && id) checkpoints.add(id);
  }
  await scoped(
    home,
    [...SESSION_DIRECTORY, "secondary"],
    false,
    async (dir) => {
      for (const name of await names(dir, "")) {
        if (groups.has(name.split(".")[0]!) && !checkpoints.has(name)) {
          throw new Error(
            "Unexpected checkpoint in the archived child's scope.",
          );
        }
      }
    },
  );
  for (const [id, expected] of groups) {
    await scoped(
      home,
      [...SESSION_DIRECTORY, "children", id],
      false,
      async (dir) => {
        if ((await names(dir, "")).some((name) => !expected.has(name))) {
          throw new Error(
            "Unexpected journal segment in the archived child's scope.",
          );
        }
      },
    );
  }
}

async function childFiles(
  home: string,
  bundle: FamilyBundle,
): Promise<Map<string, MemberFile>> {
  await checkShadowScope(home, bundle);
  const present = new Map<string, MemberFile>();
  for (const file of bundle.members) {
    if (!isChildMember(bundle, file.key)) continue;
    const { parts, name } = memberLocation(file.key);
    const info = await scoped(home, parts, false, (dir) =>
      bytesAt(dir, name, MAX_MEMBER, true),
    );
    if (!info) continue;
    if (!info.bytes.equals(file.bytes))
      throw new Error("A family member conflicts with its archive.");
    present.set(file.key, info);
  }
  return present;
}

async function cleanChildren(
  home: string,
  known: ReadonlyMap<string, MemberFile>,
  current: Current,
): Promise<boolean> {
  for (const [key, file] of known) {
    const { parts, name } = memberLocation(key);
    const removed = await scoped(home, parts, false, async (dir) => {
      if (!removeAt(dir, name, file.identity, current)) return false;
      await dir.sync();
      return true;
    });
    if (!removed) return false;
  }
  return true;
}

/** Caller holds the exclusive session writer gate and an exact operator review. */
export async function archiveFamily(
  home: string,
  review: FamilyReview,
  active: RetentionActive,
  current: Current,
): Promise<Result> {
  const before = current()
    ? await original(home, review.cwd, review.id, active)
    : undefined;
  if (!before || !current() || !sameReview(review, before.review))
    return "changed";
  const { bundle } = before;
  const name = archiveName(bundle.id);
  const archived = await scoped(home, ARCHIVE_DIRECTORY, true, async (dir) => {
    const existing = await bytesAt(dir, name, MAX_COMPRESSED, true);
    if (!existing) {
      if ((await archiveCount(dir)) >= MAX_ARCHIVED_FAMILIES)
        throw new FamilyArchiveQuotaReached();
      await createPrivate(dir, name, await encodeFamilyBundle(bundle), current);
    }
    const written = await bytesAt(dir, name, MAX_COMPRESSED, true);
    if (
      !written ||
      !sameBundle(bundle, await decodeFamilyBundle(written.bytes))
    )
      throw new Error("Family archive verification failed.");
    // Also cover a verified archive reused after interruption during publication.
    await dir.sync();
    return written;
  });
  if (!archived || !current()) return "changed";
  const fresh = await original(home, review.cwd, review.id, active);
  if (!fresh || !sameReview(review, fresh.review) || !current())
    return "changed";
  const parent = fresh.inventory.files.find(
    (file) => file.key === bundle.parentName,
  );
  if (!parent) return "changed";
  const shadows = await childFiles(home, bundle);
  if (
    shadows.size !==
    bundle.members.filter((file) => isChildMember(bundle, file.key)).length
  )
    return "changed";
  const result = await scoped(
    home,
    ARCHIVE_DIRECTORY,
    false,
    async (backup) => {
      const verifiedBackup = () => {
        const info = lstatSync(anchored(backup, name), {
          bigint: true,
          throwIfNoEntry: false,
        });
        return current() && !!info && identity(info) === archived.identity;
      };
      let committed = false;
      try {
        const removed = await scoped(
          home,
          SESSION_DIRECTORY,
          false,
          async (dir) => {
            if (
              (await readPatchSnapshot(dir, bundle.id))?.identity !==
                fresh.snapshot?.identity ||
              !removeAt(dir, bundle.parentName, parent.identity, verifiedBackup)
            )
              return false;
            committed = true;
            await dir.sync();
            return true;
          },
        );
        if (!removed) return "changed" as const;
        if (!(await cleanChildren(home, shadows, verifiedBackup)))
          return "partial" as const;
        if (
          fresh.snapshot &&
          !(await scoped(
            home,
            SESSION_DIRECTORY,
            false,
            async (dir) =>
              !(await hasLiveSessionReference(dir, bundle.id)) &&
              (await removePatchSnapshot(
                dir,
                bundle.id,
                fresh.snapshot,
                verifiedBackup,
              )),
          ))
        )
          return "partial" as const;
        return "done" as const;
      } catch (error) {
        if (committed) return "partial" as const;
        throw error;
      }
    },
  );
  return result ?? "changed";
}

/** Restore matching child files first. The parent only becomes visible after they are durable. */
export async function restoreFamily(
  home: string,
  review: FamilyReview,
  active: RetentionActive,
  current: Current,
): Promise<Result> {
  const saved = current()
    ? await stored(home, review.cwd, review.id, active, true)
    : undefined;
  if (!saved || !current() || !sameReview(review, saved.review))
    return "changed";
  let parentIdentity: string;
  if (saved.published) {
    parentIdentity = saved.published.inventory.files.find(
      (file) => file.key === saved.bundle.parentName,
    )!.identity;
  } else {
    const existing = await childFiles(home, saved.bundle);
    for (const child of saved.bundle.members) {
      if (!isChildMember(saved.bundle, child.key) || existing.has(child.key))
        continue;
      const { parts, name } = memberLocation(child.key);
      if (!current()) return "changed";
      await scoped(home, parts, true, (dir) =>
        createPrivate(dir, name, child.bytes, current),
      );
    }
    const confirmed = await stored(home, review.cwd, review.id, active, true);
    if (!confirmed || !sameReview(review, confirmed.review) || !current())
      return "changed";
    if (
      (await childFiles(home, confirmed.bundle)).size !==
      confirmed.bundle.members.filter((file) =>
        isChildMember(confirmed.bundle, file.key),
      ).length
    )
      return "changed";
    const parent = confirmed.bundle.members.find(
      (file) => file.key === "parent/" + confirmed.bundle.parentName,
    )!;
    const published = await scoped(
      home,
      SESSION_DIRECTORY,
      false,
      async (dir) => {
        const archiveStillCurrent = await scoped(
          home,
          ARCHIVE_DIRECTORY,
          false,
          async (archive) => {
            const valid = () => {
              const info = lstatSync(anchored(archive, saved.name), {
                bigint: true,
                throwIfNoEntry: false,
              });
              return (
                current() && !!info && identity(info) === saved.source.identity
              );
            };
            if (
              !(await restorePatchSnapshot(
                dir,
                confirmed.bundle.id,
                snapshotBytes(confirmed.bundle),
                valid,
              ))
            )
              return;
            return createPrivate(
              dir,
              confirmed.bundle.parentName,
              parent.bytes,
              valid,
            );
          },
        );
        return archiveStillCurrent;
      },
    );
    if (!published) return "changed";
    parentIdentity = published;
  }
  try {
    const removed = await scoped(
      home,
      SESSION_DIRECTORY,
      false,
      async (root) => {
        await root.sync();
        return scoped(home, ARCHIVE_DIRECTORY, false, async (dir) => {
          const parentUnchanged = () => {
            const info = lstatSync(anchored(root, saved.bundle.parentName), {
              bigint: true,
              throwIfNoEntry: false,
            });
            return current() && !!info && identity(info) === parentIdentity;
          };
          const journal = await readPatchSnapshot(root, saved.bundle.id);
          const expected = snapshotBytes(saved.bundle);
          if (
            (expected
              ? journal?.bytes.equals(expected) !== true
              : journal !== undefined) ||
            !removeAt(dir, saved.name, saved.source.identity, parentUnchanged)
          )
            return false;
          await dir.sync();
          return true;
        });
      },
    );
    return removed ? "done" : "partial";
  } catch {
    return "partial";
  }
}

/** Never deletes an active parent. Purge keeps the archive until verified shadow files are removed. */
export async function purgeFamily(
  home: string,
  review: FamilyReview,
  active: RetentionActive,
  current: Current,
): Promise<Result> {
  const saved = current()
    ? await stored(home, review.cwd, review.id, active)
    : undefined;
  if (!saved || !current() || !sameReview(review, saved.review))
    return "changed";
  const shadows = await childFiles(home, saved.bundle);
  const result = await scoped(home, ARCHIVE_DIRECTORY, false, async (dir) => {
    const verifiedBackup = () => {
      const info = lstatSync(anchored(dir, saved.name), {
        bigint: true,
        throwIfNoEntry: false,
      });
      return current() && !!info && identity(info) === saved.source.identity;
    };
    if (!verifiedBackup()) return "changed" as const;
    try {
      if (!(await cleanChildren(home, shadows, verifiedBackup)))
        return "partial" as const;
    } catch {
      return "partial" as const;
    }
    const checked = await stored(home, review.cwd, review.id, active);
    if (!checked || !sameReview(review, checked.review) || !verifiedBackup())
      return "changed" as const;
    if (!removeAt(dir, checked.name, checked.source.identity, verifiedBackup))
      return "changed" as const;
    try {
      await dir.sync();
      await purgeUnreferencedPatchSnapshot(home, checked.bundle.id);
      const alternate = await withDirectories(
        home,
        false,
        async (root, archive) =>
          !!(await statOptional(anchored(root, checked.bundle.parentName))) ||
          (!!archive &&
            (await names(archive, ".gz")).some(
              (name) => ARCHIVED.exec(name)?.[2] === checked.bundle.parentName,
            )),
      );
      if (!alternate)
        await removeLibraryMetadata(home, checked.bundle.parentName);
    } catch {
      return "partial" as const;
    }
    return "done" as const;
  });
  return result ?? "changed";
}
