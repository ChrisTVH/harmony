import { createHash } from "node:crypto";
import {
  MAX_BYTES,
  SessionFormatError,
  SessionSizeError,
  transcriptChunks,
} from "./files.ts";
import { MAX_SNAPSHOT_BYTES, type PatchSnapshot } from "./patch-snapshots.ts";
import type { FileHandle } from "node:fs/promises";

const TAG = "HARMONY-SNAPSHOT-1";
const FRAME =
  /^HARMONY-SNAPSHOT-1 ([1-9][0-9]{0,8}) ([1-9][0-9]{0,8}) ([a-f0-9]{64})\n(?![\s\S])/u;
export const MAX_ARCHIVE_BYTES = MAX_BYTES + MAX_SNAPSHOT_BYTES + 1_048_576;
export const SNAPSHOT_FRAME_LIMIT = 128;
export const HEADER_PREFIX_BYTES = 8192 + SNAPSHOT_FRAME_LIMIT;
type Frame = { transcript: number; snapshot: number; digest: string };
const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

function parseFrame(line: Buffer): Frame | undefined {
  const text = line.toString("ascii");
  if (!text.startsWith(TAG)) return;
  const match = FRAME.exec(text);
  const transcript = Number(match?.[1]);
  const snapshot = Number(match?.[2]);
  if (
    !match ||
    transcript > MAX_BYTES ||
    snapshot > MAX_SNAPSHOT_BYTES ||
    !line.equals(Buffer.from(text))
  ) {
    throw new SessionFormatError("Invalid session snapshot archive frame.");
  }
  return { transcript, snapshot, digest: match[3]! };
}

/** Accepts legacy gzip transcripts and the new framed stream without parsing journal contents. */
export async function* snapshotArchiveChunks(
  source: FileHandle,
  length: number,
  snapshot: PatchSnapshot | undefined,
): AsyncGenerator<Buffer> {
  if (snapshot)
    yield Buffer.from(
      TAG +
        " " +
        length +
        " " +
        snapshot.bytes.length +
        " " +
        sha256(snapshot.bytes) +
        "\n",
    );
  let seen = 0;
  for await (const part of transcriptChunks(source, length)) {
    seen += part.length;
    yield part;
  }
  if (seen !== length)
    throw new SessionSizeError("Session changed size during archive.");
  if (snapshot) yield snapshot.bytes;
}

/** Return only the transcript's preview bytes, never data from its private journal. */
export function archiveTranscriptPrefix(bytes: Buffer, limit: number): Buffer {
  const newline = bytes.indexOf(10);
  if (newline < 0) return Buffer.alloc(0);
  const start = newline + 1;
  const frame = parseFrame(bytes.subarray(0, start));
  return frame
    ? bytes.subarray(start, start + Math.min(limit, frame.transcript))
    : bytes.subarray(0, limit);
}

export function transcriptPrefix(bytes: Buffer): Buffer | undefined {
  const transcript = archiveTranscriptPrefix(bytes, 8192);
  const end = transcript.indexOf(10);
  if (end >= 0 && end < 8192) return transcript.subarray(0, end + 1);
}

export class SnapshotArchiveReader {
  private pending: Buffer | undefined = Buffer.alloc(0);
  private frame?: Frame;
  private seen = 0;
  private received = 0;
  private journal?: Buffer;

  feed(chunk: Buffer): Buffer {
    if (this.pending) {
      const start =
        this.pending.length === 0
          ? chunk
          : Buffer.concat([this.pending, chunk]);
      const newline = start.indexOf(10);
      if (newline < 0) {
        if (start.length >= 8192)
          throw new SessionFormatError("Unreadable session archive header.");
        this.pending = start;
        return Buffer.alloc(0);
      }
      this.pending = undefined;
      this.frame = parseFrame(start.subarray(0, newline + 1));
      if (this.frame) {
        this.journal = Buffer.alloc(this.frame.snapshot);
        chunk = start.subarray(newline + 1);
      } else chunk = start;
    }
    if (!this.frame) {
      this.seen += chunk.length;
      if (this.seen > MAX_BYTES)
        throw new SessionSizeError("Restored session exceeds its byte limit.");
      return chunk;
    }
    const take = Math.min(this.frame.transcript - this.seen, chunk.length);
    this.seen += take;
    const suffix = chunk.subarray(take);
    if (suffix.length + this.received > this.frame.snapshot)
      throw new SessionSizeError("Snapshot data exceeded its declared length.");
    suffix.copy(this.journal!, this.received);
    this.received += suffix.length;
    return chunk.subarray(0, take);
  }

  finish(): Buffer | undefined {
    if (
      this.pending ||
      (this.frame &&
        (this.frame.transcript !== this.seen ||
          this.frame.snapshot !== this.received ||
          sha256(this.journal!) !== this.frame.digest))
    ) {
      throw new SessionFormatError(
        "Invalid or incomplete session snapshot archive.",
      );
    }
    return this.journal;
  }
}
