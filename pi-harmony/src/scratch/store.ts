import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, statfs, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { anchored } from "../agents/operator-files.ts";

import { ScratchError } from "./errors.ts";
export const FILE_BYTES = 16 * 1024;
export const SCRATCH_ROOT = "/tmp/harmony";
export const SCRATCH_ATTACHMENTS = SCRATCH_ROOT + "/operator-attachments";
export const ATTACHMENT_BYTES = 16 * 1024 * 1024;
const ATTACHMENT_IMAGE_BYTES = 4 * 1024 * 1024;
export type ScratchAttachmentMime =
  "text/plain" | "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export interface ScratchAttachment {
  name: string;
  mimeType: ScratchAttachmentMime;
  bytes: Uint8Array;
}
export interface RetainedAttachments {
  paths: string[];
  assertCurrent(): void;
  discard(): Promise<void>;
}
export function isScratchAttachmentPath(path: unknown): boolean {
  return (
    typeof path === "string" &&
    (path === SCRATCH_ATTACHMENTS || path.startsWith(SCRATCH_ATTACHMENTS + "/"))
  );
}
export const IMPORT_BYTES = 8192;
export const IMPORT_FILES = 4;
export type ScratchImage = { path: string; text: string | null };
type ScratchFile = { handle: FileHandle; bytes: number; revision: string };
type AttachmentFile = ScratchFile & { mimeType: ScratchAttachmentMime };
const attachmentExt: Record<ScratchAttachmentMime, string> = {
  "text/plain": ".txt",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};
function reserved(path: string): void {
  if (isScratchAttachmentPath(path))
    throw new ScratchError("attachment_private");
}
function checkAttachment(entry: ScratchAttachment): void {
  if (
    typeof entry.name !== "string" ||
    !entry.name ||
    entry.name.length > 4096 ||
    !Object.hasOwn(attachmentExt, entry.mimeType) ||
    !(entry.bytes instanceof Uint8Array) ||
    entry.bytes.byteLength >
      (entry.mimeType === "text/plain" ? FILE_BYTES : ATTACHMENT_IMAGE_BYTES)
  ) {
    throw new ScratchError("attachment_limit");
  }
  const head = Buffer.from(entry.bytes.subarray(0, 16));
  switch (entry.mimeType) {
    case "text/plain":
      try {
        if (entry.bytes.includes(0)) throw new Error();
        new TextDecoder("utf8", { fatal: true }).decode(entry.bytes);
        return;
      } catch {
        throw new ScratchError("attachment_format");
      }
    case "image/png":
      if (
        head
          .subarray(0, 8)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      )
        return;
      break;
    case "image/jpeg":
      if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return;
      break;
    case "image/gif":
      if (["GIF87a", "GIF89a"].includes(head.toString("ascii", 0, 6))) return;
      break;
    case "image/webp":
      if (
        head.toString("ascii", 0, 4) === "RIFF" &&
        head.toString("ascii", 8, 12) === "WEBP"
      )
        return;
      break;
  }
  throw new ScratchError("attachment_format");
}
function attachmentPath(
  batch: string,
  index: number,
  name: string,
  mime: ScratchAttachmentMime,
): string {
  const file = basename(name);
  const extension = attachmentExt[mime];
  const basenameWithNoExtension = extname(file)
    ? file.slice(0, -extname(file).length)
    : file;
  const safe =
    basenameWithNoExtension
      .replace(/[^a-zA-Z0-9_.-]+/gu, "-")
      .replace(/^[.-]+|[.-]+$/gu, "")
      .slice(0, 48) || "attachment";
  return scratchFilePath(
    `${SCRATCH_ATTACHMENTS}/${batch}/${index + 1}-${safe}${extension}`,
  );
}
const MAX_FILES = 32;
const DIR_FLAGS =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

export function scratchFilePath(path: string): string {
  if (
    !path.startsWith(SCRATCH_ROOT + "/") ||
    path.length > 240 ||
    !path
      .slice(SCRATCH_ROOT.length + 1)
      .split("/")
      .every((part) =>
        /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}(?![\s\S])/u.test(part),
      )
  ) {
    throw new ScratchError("path");
  }
  return path;
}

export function scratchDirectory(path: string): string {
  const directory = path.endsWith("/") ? path.slice(0, -1) : path;
  return directory === SCRATCH_ROOT ? directory : scratchFilePath(directory);
}

export function scratchCapacity(fs: {
  bsize: bigint;
  bavail: bigint;
  blocks: bigint;
}) {
  const availableBytes = Number(fs.bavail * fs.bsize);
  const low = fs.blocks > 0n && fs.bavail * 10n < fs.blocks;
  return {
    availableBytes,
    ...(low && {
      warning:
        "The filesystem backing scratch is almost full. Remove unused test files.",
    }),
  };
}

/** Operator-selected only; never derived from a model path. */
async function openRoot(root: string): Promise<FileHandle> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined)
    throw new ScratchError("unsupported");
  const parent = await open(dirname(root), DIR_FLAGS);
  try {
    const info = await parent.stat();
    const trustworthy =
      (info.uid === uid && !(info.mode & 0o022)) ||
      (info.uid === 0 && Boolean(info.mode & 0o1000));
    if (!trustworthy) throw new ScratchError("parent");
    const path = anchored(parent, basename(root));
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
    const dir = await open(path, DIR_FLAGS);
    try {
      const stat = await dir.stat();
      if (stat.uid !== uid || (stat.mode & 0o777) !== 0o700)
        throw new ScratchError("private");
      return dir;
    } catch (error) {
      await dir.close();
      throw error;
    }
  } finally {
    await parent.close();
  }
}

export class ScratchStore {
  private readonly files = new Map<string, ScratchFile>();
  private readonly revisionKey = randomBytes(32);
  private readonly attachments = new Map<string, AttachmentFile>();
  private attachmentBytes = 0;
  private root?: FileHandle;
  private tail = Promise.resolve();
  private retired = false;

  constructor(private readonly location = SCRATCH_ROOT) {}

  private run<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.tail.then(async () => {
      if (this.retired) throw new ScratchError("closed");
      return work();
    });
    this.tail = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }

  async close(): Promise<void> {
    this.retired = true;
    await this.tail;
    // Clear the references before awaiting, so repeated shutdown events cannot close twice.
    const handles = [...this.files.values(), ...this.attachments.values()].map(
      (file) => file.handle,
    );
    if (this.root) handles.push(this.root);
    this.files.clear();
    this.attachments.clear();
    this.attachmentBytes = 0;
    this.root = undefined;
    await Promise.allSettled(handles.map((handle) => handle.close()));
  }

  capacity() {
    return this.run(async () => {
      const dir = (this.root ??= await openRoot(this.location));
      const base = {
        files: this.files.size + this.attachments.size,
        maxFiles: MAX_FILES,
      };
      try {
        const fs = await statfs("/proc/self/fd/" + dir.fd, { bigint: true });
        return { ...base, ...scratchCapacity(fs) };
      } catch {
        return {
          ...base,
          availableBytes: null,
          warning: "The free space for scratch could not be determined.",
        };
      }
    });
  }

  list() {
    return this.run(async () =>
      [...this.files]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, file]) => ({ path, bytes: file.bytes })),
    );
  }

  private async readBytes(file: ScratchFile): Promise<Buffer> {
    const bytes = Buffer.alloc(file.bytes);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0) throw new ScratchError("failed");
      offset += bytesRead;
    }
    return bytes;
  }

  private async readFile(file: ScratchFile): Promise<string> {
    return (await this.readBytes(file)).toString("utf8");
  }

  readAttachment(path: string, mode: "text" | "image") {
    return this.run(async () => {
      const file = this.attachments.get(scratchFilePath(path));
      if (!file) throw new ScratchError("missing");
      if ((mode === "text") !== (file.mimeType === "text/plain"))
        throw new ScratchError("attachment_format");
      const assertCurrent = () => {
        if (this.retired || this.attachments.get(path) !== file)
          throw new ScratchError("scope");
      };
      const bytes = await this.readBytes(file);
      assertCurrent();
      return { bytes, mimeType: file.mimeType, assertCurrent };
    });
  }

  async retainAttachments(
    entries: readonly ScratchAttachment[],
    assertCurrent: () => void,
  ): Promise<RetainedAttachments> {
    if (
      entries.length < 1 ||
      entries.length > MAX_FILES ||
      entries.reduce((sum, item) => sum + item.bytes.byteLength, 0) >
        ATTACHMENT_BYTES
    )
      throw new ScratchError("attachment_limit");
    assertCurrent();
    // Capture stable inputs before the queued storage operation; callers
    // cannot change the approved bytes or path while descriptors open.
    const parts = entries.map((item) => {
      checkAttachment(item);
      return {
        name: item.name,
        mimeType: item.mimeType,
        bytes: Buffer.from(item.bytes),
      };
    });
    return this.run(async () => {
      const size = parts.reduce((sum, item) => sum + item.bytes.byteLength, 0);
      if (this.attachmentBytes + size > ATTACHMENT_BYTES)
        throw new ScratchError("attachment_limit");
      if (this.files.size + this.attachments.size + parts.length > MAX_FILES)
        throw new ScratchError("count");
      const batch = randomUUID();
      const paths = parts.map(({ name, mimeType }, index) =>
        attachmentPath(batch, index, name, mimeType),
      );
      if (paths.some((path) => this.attachments.has(path)))
        throw new ScratchError("conflict");
      const staged = new Map<string, AttachmentFile>();
      try {
        for (const [i, { bytes, mimeType }] of parts.entries()) {
          assertCurrent();
          staged.set(paths[i]!, {
            ...(await this.allocateBytes(bytes, true)),
            mimeType,
          });
        }
        if (this.retired) throw new ScratchError("closed");
        assertCurrent();
        for (const [path, file] of staged) this.attachments.set(path, file);
        this.attachmentBytes += size;
      } catch (error) {
        await Promise.allSettled(
          [...staged.values()].map((file) => file.handle.close()),
        );
        throw error;
      }
      const discard = async () => {
        if (this.retired) return; // close() owns teardown once retirement starts.
        const handles: FileHandle[] = [];
        // Revoke immediately. An already-started read must pass its identity
        // check again; only close its descriptor after in-flight work settles.
        for (const [path, file] of staged) {
          if (this.attachments.get(path) !== file) continue;
          this.attachments.delete(path);
          this.attachmentBytes -= file.bytes;
          handles.push(file.handle);
        }
        await this.tail;
        await Promise.allSettled(handles.map((handle) => handle.close()));
      };
      return {
        paths,
        assertCurrent: () => {
          if (
            this.retired ||
            [...staged].some(
              ([path, file]) => this.attachments.get(path) !== file,
            )
          )
            throw new ScratchError("scope");
        },
        discard,
      };
    });
  }

  read(path: string): Promise<string> {
    return this.run(async () => {
      reserved(path);
      const file = this.files.get(scratchFilePath(path));
      if (!file) throw new ScratchError("missing");
      return this.readFile(file);
    });
  }

  searchText(root: string, accepts: (relative: string) => boolean) {
    return this.run(async () => {
      const items = [];
      for (const [path, file] of [...this.files].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        if (path !== root && !path.startsWith(root + "/")) continue;
        if (
          !accepts(path === root ? basename(path) : path.slice(root.length + 1))
        )
          continue;
        items.push({ path, text: await this.readFile(file) });
      }
      return items;
    });
  }

  snapshot(paths: readonly string[]) {
    return this.run(async () => {
      if (
        paths.length < 1 ||
        paths.length > IMPORT_FILES ||
        new Set(paths).size !== paths.length
      ) {
        throw new Error("Select 1 to 4 distinct scratch input files.");
      }
      const selected = paths.map((path) => {
        reserved(path);
        const file = this.files.get(scratchFilePath(path));
        if (!file) throw new ScratchError("missing");
        return { path, file };
      });
      if (
        selected.reduce((sum, entry) => sum + entry.file.bytes, 0) >
        IMPORT_BYTES
      ) {
        throw new Error("Terminal scratch inputs exceed 8 KiB total.");
      }
      const items = [];
      for (const { path, file } of selected) {
        items.push({
          path: path.slice(SCRATCH_ROOT.length + 1),
          text: await this.readFile(file),
        });
      }
      const assertCurrent = () => {
        if (
          this.retired ||
          selected.some(({ path, file }) => this.files.get(path) !== file)
        ) {
          throw new Error(
            "A selected scratch input changed. Review the command again.",
          );
        }
      };
      assertCurrent();
      return { items, assertCurrent };
    });
  }

  assertAvailable(path: string): void {
    path = scratchFilePath(path);
    reserved(path);
    if (
      this.retired ||
      this.files.has(path) ||
      [...this.files.keys()].some(
        (file) => file.startsWith(path + "/") || path.startsWith(file + "/"),
      )
    )
      throw new Error("Choose a new, unused scratch destination.");
    if (this.files.size + this.attachments.size >= MAX_FILES)
      throw new ScratchError("count");
  }

  private allocate(text: string): Promise<ScratchFile> {
    if (Buffer.byteLength(text) > FILE_BYTES || /[\0\p{Surrogate}]/u.test(text))
      throw new ScratchError("text");
    return this.allocateBytes(Buffer.from(text));
  }

  private async allocateBytes(
    bytes: Uint8Array,
    readOnly = false,
  ): Promise<ScratchFile> {
    let handle: FileHandle | undefined;
    let readonlyHandle: FileHandle | undefined;
    try {
      const dir = (this.root ??= await openRoot(this.location));
      const temp = anchored(dir, "empty-" + randomUUID());
      handle = await open(
        temp,
        constants.O_RDWR |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      await unlink(temp);
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 0 || info.size !== 0)
        throw new ScratchError("failed");
      await handle.writeFile(bytes);
      // A delayed allocation failure must not replace the old file.
      await handle.datasync();
      if (readOnly) {
        // Reopen precisely this unlinked inode through its own descriptor;
        // no public name can be substituted for it.
        await handle.chmod(0o400);
        readonlyHandle = await open(
          "/proc/self/fd/" + handle.fd,
          constants.O_RDONLY,
        );
        const stat = await readonlyHandle.stat();
        if (
          stat.ino !== info.ino ||
          stat.dev !== info.dev ||
          stat.nlink !== 0 ||
          stat.size !== bytes.byteLength
        ) {
          throw new ScratchError("failed");
        }
        await handle.close();
        handle = readonlyHandle;
        readonlyHandle = undefined;
      }
      const file = { handle, bytes: bytes.byteLength, revision: randomUUID() };
      handle = undefined;
      return file;
    } catch (error) {
      if (hasCode(error, "ENOSPC") || hasCode(error, "EDQUOT"))
        throw new ScratchError("full");
      throw error;
    } finally {
      await Promise.allSettled(
        [handle, readonlyHandle].flatMap((item) =>
          item ? [item.close()] : [],
        ),
      );
    }
  }

  private async replace(
    updates: readonly ScratchImage[],
    assertCurrent: () => void,
    apply = true,
  ): Promise<void> {
    const names = new Set(this.files.keys());
    for (const { path, text } of updates) {
      scratchFilePath(path);
      reserved(path);
      if (text === null) names.delete(path);
      else names.add(path);
    }
    if (names.size + this.attachments.size > MAX_FILES)
      throw new ScratchError("count");
    for (const name of names) {
      if ([...names].some((other) => other.startsWith(name + "/")))
        throw new ScratchError("conflict");
    }
    assertCurrent();
    if (!apply) return;
    const prepared = new Map<string, ScratchFile>();
    const retired: ScratchFile[] = [];
    try {
      for (const { path, text } of updates) {
        assertCurrent();
        if (text !== null) prepared.set(path, await this.allocate(text));
      }
      if (this.retired) throw new ScratchError("closed");
      assertCurrent();
      // No await between swapping descriptors: observers see all old or all new files.
      for (const { path } of updates) {
        const existing = this.files.get(path);
        if (existing) retired.push(existing);
        const replacement = prepared.get(path);
        if (replacement) this.files.set(path, replacement);
        else this.files.delete(path);
      }
      prepared.clear();
    } finally {
      await Promise.allSettled(
        [...prepared.values(), ...retired].map((file) => file.handle.close()),
      );
    }
  }

  write(
    path: string,
    text: string,
    assertCurrent: () => void = () => {},
  ): Promise<void> {
    return this.run(() => this.replace([{ path, text }], assertCurrent));
  }

  patch<T>(
    paths: readonly string[],
    apply: boolean,
    assertCurrent: () => void,
    plan: (
      before: ScratchImage[],
      revisionSource: (directive: string) => string,
    ) => Promise<{ after: ScratchImage[]; report: T }>,
  ): Promise<T> {
    return this.run(async () => {
      assertCurrent();
      if (
        paths.length < 1 ||
        paths.length > 8 ||
        new Set(paths).size !== paths.length
      )
        throw new ScratchError("invalid");
      const before: ScratchImage[] = [];
      let bytes = 0;
      for (const path of paths) {
        reserved(path);
        const file = this.files.get(scratchFilePath(path));
        bytes += file?.bytes ?? 0;
        if (bytes > IMPORT_BYTES) throw new ScratchError("patch_size");
        before.push({ path, text: file ? await this.readFile(file) : null });
      }
      assertCurrent();
      const revisions = paths.map((path) => [
        path,
        this.files.get(path)?.revision ?? null,
      ]);
      const { after, report } = await plan(before, (directive) =>
        createHmac("sha256", this.revisionKey)
          .update(JSON.stringify([directive, revisions]))
          .digest("hex"),
      );
      if (
        after.length !== paths.length ||
        after.some((file, index) => file.path !== paths[index])
      )
        throw new ScratchError("invalid");
      const updates = after.filter(
        (file, index) => file.text !== before[index]?.text,
      );
      await this.replace(updates, assertCurrent, apply);
      return report;
    });
  }

  remove(path: string, assertCurrent: () => void = () => {}): Promise<boolean> {
    return this.run(async () => {
      assertCurrent();
      path = scratchFilePath(path);
      reserved(path);
      const old = this.files.get(path);
      if (!old) return false;
      this.files.delete(path);
      await old.handle.close();
      return true;
    });
  }
}
