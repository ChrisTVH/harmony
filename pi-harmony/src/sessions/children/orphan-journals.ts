import { createHash } from "node:crypto";
import { fstatSync, lstatSync, renameSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { inspectChildJournalDirectory } from "./journal.ts";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import {
  ARCHIVED,
  identity,
  NAME,
  names,
  OPEN_FLAGS,
  privateDirectory,
  privateRegular,
  statOptional,
  transcriptChunks,
  transcriptHeader,
} from "../retention/files.ts";
import { SESSION_DIRECTORY } from "../retention/lock.ts";

const CHILDREN = [...SESSION_DIRECTORY, "children"];
const QUARANTINE = [...SESSION_DIRECTORY, "quarantined-children"];
const MAX_QUARANTINE = 128;
const MAX_REFERENCE_BYTES = 256 * 1024 * 1024;
const INACTIVE = 7 * 86_400_000;
const FAMILY_SUFFIX = ".family.gz";
export const NATIVE_CHILD_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/u;

export interface OrphanReview {
  readonly id: string;
  readonly cwd: string;
  readonly parent: string;
  readonly files: number;
  readonly proof: string;
}
type Current = () => boolean;

function scoped<T>(
  home: string,
  parts: readonly string[],
  fn: (dir: FileHandle) => Promise<T>,
  create = false,
) {
  return withOperatorDirectory(
    home,
    parts,
    !create,
    async (dir) => {
      privateDirectory(await dir.stat({ bigint: true }));
      return fn(dir);
    },
    create,
  );
}

function fingerprint(
  dir: FileHandle,
  files: readonly string[],
  cutoff: number,
): { proof: string; directory: string } {
  const stamp = fstatSync(dir.fd, { bigint: true });
  if (Number(stamp.mtimeMs) > cutoff || files.length < 1 || files.length > 64)
    throw new Error("Child journal is not settled for quarantine.");
  const directory = identity(stamp);
  const parts: string[][] = [["directory", directory]];
  for (const name of files) {
    const file = lstatSync(anchored(dir, name), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (
      !file ||
      !privateRegular(file) ||
      (file.mode & 0o777n) !== 0o600n ||
      Number(file.mtimeMs) > cutoff
    ) {
      throw new Error("Unsafe or recent child journal.");
    }
    parts.push([name, identity(file)]);
  }
  if (directory !== identity(fstatSync(dir.fd, { bigint: true })))
    throw new Error("Child journal directory changed.");
  return {
    proof: createHash("sha256").update(JSON.stringify(parts)).digest("hex"),
    directory,
  };
}

async function custody(
  home: string,
  root: FileHandle,
  parents: readonly string[],
  child: string,
  current: Current,
): Promise<boolean> {
  const ids = new Set([...parents, child]);
  const entries = await names(root, ".jsonl");
  let processed = 0;
  const needle = Buffer.from(child);
  for (const name of entries) {
    if (!current()) return true;
    const id = NAME.exec(name)?.[1];
    if (!id) throw new Error("Unrecognized session filename.");
    if (ids.has(id)) return true;
    const path = anchored(root, name);
    const fd = await open(path, OPEN_FLAGS);
    try {
      const before = await fd.stat({ bigint: true });
      if (!privateRegular(before)) throw new Error("Unsafe live session.");
      const header = await transcriptHeader(fd);
      if (header.id !== id)
        throw new Error("Unverified live session identifier.");
      if (header.parent !== undefined) {
        const ancestor = NAME.exec(basename(header.parent))?.[1];
        if (
          !isAbsolute(header.parent) ||
          !ancestor ||
          header.parent.includes("\0")
        ) {
          throw new Error("Unverified live session parent.");
        }
        if (ids.has(ancestor)) return true;
      }
      let tail = Buffer.alloc(0);
      for await (const chunk of transcriptChunks(
        fd,
        MAX_REFERENCE_BYTES - processed,
      )) {
        if (!current()) return true;
        const window = Buffer.concat([tail, chunk]);
        if (window.includes(needle)) return true;
        tail = window.subarray(Math.max(0, window.length - needle.length + 1));
      }
      processed += Number(before.size);
      const after = await statOptional(path);
      if (
        !after ||
        identity(before) !== identity(after) ||
        identity(before) !== identity(await fd.stat({ bigint: true }))
      ) {
        throw new Error("Live session changed during reference scan.");
      }
    } finally {
      await fd.close();
    }
  }
  const flat = await scoped(home, [...SESSION_DIRECTORY, "archived"], (dir) =>
    names(dir, ".gz"),
  );
  if (
    flat?.some((name) => {
      const source = ARCHIVED.exec(name)?.[2];
      const id = source && NAME.exec(source)?.[1];
      return !id || ids.has(id);
    })
  )
    return true;
  const bundles = await scoped(
    home,
    [...SESSION_DIRECTORY, "archived-families"],
    (dir) => names(dir, FAMILY_SUFFIX),
  );
  return !!bundles?.some((name) =>
    ids.has(name.slice(0, -FAMILY_SUFFIX.length)),
  );
}

/** Only the expected native directory can move; callers hold the exclusive writer lock. */
export async function reviewOrphanJournal(
  home: string,
  cwd: string,
  id: string,
  now: number,
  current: Current,
): Promise<OrphanReview | undefined> {
  if (
    !NATIVE_CHILD_ID.test(id) ||
    !Number.isSafeInteger(now) ||
    now < INACTIVE ||
    !current()
  )
    return;
  const source = await scoped(home, [...CHILDREN, id], async (dir) => {
    const files = await names(dir, "");
    const cutoff = now - INACTIVE;
    const { proof } = fingerprint(dir, files, cutoff);
    const inferred = await inspectChildJournalDirectory(dir, id, files);
    const parent = basename(inferred.parentSession);
    const parentId = NAME.exec(parent)?.[1];
    if (
      inferred.cwd !== cwd ||
      !parentId ||
      parentId === id ||
      inferred.parentSession !== join(home, ...SESSION_DIRECTORY, parent)
    )
      return;
    if (fingerprint(dir, await names(dir, ""), cutoff).proof !== proof) return;
    return { id, cwd, parent, parentId, files: files.length, proof };
  });
  if (!source || !current()) return;
  const protectedChild = await scoped(home, SESSION_DIRECTORY, (root) =>
    custody(home, root, [source.parentId], id, current),
  );
  return protectedChild !== false || !current() ? undefined : source;
}

export async function quarantineOrphanJournal(
  home: string,
  review: OrphanReview,
  now: number,
  current: Current,
): Promise<"done" | "changed" | "partial"> {
  const fresh = await reviewOrphanJournal(
    home,
    review.cwd,
    review.id,
    now,
    current,
  );
  if (
    !fresh ||
    fresh.proof !== review.proof ||
    fresh.parent !== review.parent ||
    fresh.files !== review.files
  )
    return "changed";
  const moved = await scoped(home, CHILDREN, (live) =>
    scoped(
      home,
      QUARANTINE,
      async (quarantine) => {
        const existing = await names(quarantine, "");
        if (existing.includes(review.id)) return "changed" as const;
        if (existing.length >= MAX_QUARANTINE)
          throw new Error("Child journal quarantine is full.");
        return scoped(home, [...CHILDREN, review.id], async (child) => {
          const files = await names(child, "");
          const seal = fingerprint(child, files, now - INACTIVE);
          if (seal.proof !== review.proof) return "changed" as const;
          const from = anchored(live, review.id),
            to = anchored(quarantine, review.id);
          // Both roots are owner-private. Under the writer gate, do not yield from the
          // final identity and no-replacement checks until the atomic directory move.
          const source = lstatSync(from, {
            bigint: true,
            throwIfNoEntry: false,
          });
          if (
            !current() ||
            !source ||
            identity(source) !== seal.directory ||
            lstatSync(to, { throwIfNoEntry: false })
          )
            return "changed" as const;
          renameSync(from, to);
          try {
            await quarantine.sync();
            await live.sync();
          } catch {
            return "partial" as const;
          }
          return "done" as const;
        });
      },
      true,
    ),
  );
  return moved ?? "changed";
}
