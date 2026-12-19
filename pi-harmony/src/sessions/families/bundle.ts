import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { NAME } from "../retention/files.ts";
import {
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_SESSION_ID,
} from "../retention/patch-snapshots.ts";

const MiB = 1024 * 1024;
const MAX_MEMBERS_BYTES = 32 * MiB;
const MAX_ENVELOPE_BYTES = 45 * MiB;
const MAX_COMPRESSED_BYTES = 46 * MiB;
const MAX_ENTRIES = 2048;
const VERSION = 1;
const zip = promisify(gzip);
const unzip = promisify(gunzip);

const CHILD_ID =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const ROUND = "(?:[1-9]|[12][0-9]|3[0-2])";
const MEMBER = new RegExp(
  `^(?:secondary/${CHILD_ID}\\.${ROUND}\\.(?:json|claim)|children/${CHILD_ID}/${ROUND}\\.(?:admitted|completed)\\.jsonl)(?![\\s\\S])`,
  "u",
);
const DIGEST = /^[0-9a-f]{64}(?![\s\S])/u;

export interface FamilyBundle {
  id: string;
  cwd: string;
  parentName: string;
  members: readonly { key: string; bytes: Buffer }[];
}

interface WireMember {
  key: string;
  sha256: string;
  base64: string;
}

function invalid(): never {
  throw new Error("Invalid or oversized Harmony family archive.");
}

function record(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validHeader(id: unknown, cwd: unknown, parentName: unknown): boolean {
  return (
    typeof id === "string" &&
    typeof cwd === "string" &&
    isAbsolute(cwd) &&
    !cwd.includes("\0") &&
    Buffer.byteLength(cwd) <= 4096 &&
    typeof parentName === "string" &&
    Buffer.byteLength(parentName) <= 255 &&
    NAME.exec(parentName)?.[1] === id
  );
}

export function snapshotMemberKey(id: string): string {
  return "snapshots/" + id + "/journal.json";
}
function isSnapshotKey(key: string, id: string): boolean {
  return SNAPSHOT_SESSION_ID.test(id) && key === snapshotMemberKey(id);
}
function validKey(key: string, parent: string, id: string): boolean {
  return key === parent || MEMBER.test(key) || isSnapshotKey(key, id);
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function envelope(
  id: string,
  cwd: string,
  parentName: string,
  members: readonly WireMember[],
): string {
  return JSON.stringify({ version: VERSION, id, cwd, parentName, members });
}

/** A bounded prefix can protect metadata, but cannot authorize restoring a family. */
export function familyParentFromPrefix(
  prefix: Buffer,
  expectedId: string,
): string | undefined {
  const text = prefix.toString("utf8");
  const end = text.indexOf(',"members":[');
  if (end < 0) return;
  try {
    const raw = text.slice(0, end) + "}";
    const value: unknown = JSON.parse(raw);
    if (
      !record(value, ["version", "id", "cwd", "parentName"]) ||
      value.version !== VERSION ||
      value.id !== expectedId ||
      !validHeader(value.id, value.cwd, value.parentName) ||
      JSON.stringify({
        version: VERSION,
        id: value.id,
        cwd: value.cwd,
        parentName: value.parentName,
      }) !== raw
    )
      return;
    return value.parentName as string;
  } catch {
    /* Unclear recovery state: callers keep all possibly linked metadata. */
  }
}

/** A private transport container, not evidence that a file belongs to this family. */
export async function encodeFamilyBundle(
  bundle: FamilyBundle,
): Promise<Buffer> {
  const { id, cwd, parentName, members } = bundle;
  if (
    !validHeader(id, cwd, parentName) ||
    !Array.isArray(members) ||
    members.length < 1 ||
    members.length > MAX_ENTRIES
  )
    invalid();
  const parent = "parent/" + parentName;
  let total = 0;
  const seen = new Set<string>();
  const wire: WireMember[] = [];
  for (const { key, bytes } of members) {
    if (
      typeof key !== "string" ||
      !validKey(key, parent, id) ||
      seen.has(key) ||
      !Buffer.isBuffer(bytes)
    )
      invalid();
    total += bytes.length;
    if (
      total > MAX_MEMBERS_BYTES ||
      (isSnapshotKey(key, id) &&
        (!bytes.length || bytes.length > MAX_SNAPSHOT_BYTES))
    )
      invalid();
    seen.add(key);
    wire.push({ key, sha256: digest(bytes), base64: bytes.toString("base64") });
  }
  if (!seen.has(parent)) invalid();
  wire.sort((left, right) => compare(left.key, right.key));
  const text = envelope(id, cwd, parentName, wire);
  if (Buffer.byteLength(text) > MAX_ENVELOPE_BYTES) invalid();
  const compressed = await zip(text);
  if (compressed.length > MAX_COMPRESSED_BYTES) invalid();
  return compressed;
}

export async function decodeFamilyBundle(
  compressed: Buffer,
): Promise<FamilyBundle> {
  if (
    !Buffer.isBuffer(compressed) ||
    compressed.length < 1 ||
    compressed.length > MAX_COMPRESSED_BYTES
  )
    invalid();
  let text: string;
  let value: unknown;
  try {
    const decoded = await unzip(compressed, {
      maxOutputLength: MAX_ENVELOPE_BYTES,
    });
    // Keep the BOM visible so it cannot become a second spelling of the envelope.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      decoded,
    );
    value = JSON.parse(text);
  } catch {
    return invalid();
  }
  if (
    !record(value, ["version", "id", "cwd", "parentName", "members"]) ||
    value.version !== VERSION
  )
    invalid();
  const { id, cwd, parentName, members } = value;
  if (
    typeof id !== "string" ||
    typeof cwd !== "string" ||
    typeof parentName !== "string" ||
    !validHeader(id, cwd, parentName) ||
    !Array.isArray(members) ||
    members.length < 1 ||
    members.length > MAX_ENTRIES
  )
    invalid();
  const parent = "parent/" + parentName;
  const decoded: { key: string; bytes: Buffer }[] = [];
  const wire: WireMember[] = [];
  let previous = "";
  let hasParent = false;
  let total = 0;
  for (const member of members) {
    if (!record(member, ["key", "sha256", "base64"])) invalid();
    const { key, sha256, base64 } = member;
    if (
      typeof key !== "string" ||
      !validKey(key, parent, id) ||
      compare(previous, key) >= 0 ||
      typeof sha256 !== "string" ||
      !DIGEST.test(sha256) ||
      typeof base64 !== "string" ||
      base64.length % 4 !== 0 ||
      base64.length > 4 * Math.ceil((MAX_MEMBERS_BYTES - total) / 3)
    )
      invalid();
    const bytes = Buffer.from(base64, "base64");
    total += bytes.length;
    if (
      total > MAX_MEMBERS_BYTES ||
      bytes.toString("base64") !== base64 ||
      digest(bytes) !== sha256 ||
      (isSnapshotKey(key, id) &&
        (!bytes.length || bytes.length > MAX_SNAPSHOT_BYTES))
    )
      invalid();
    decoded.push({ key, bytes });
    wire.push({ key, sha256, base64 });
    previous = key;
    hasParent ||= key === parent;
  }
  // An exact canonical envelope also rejects duplicate JSON properties and alternate spellings.
  if (!hasParent || envelope(id, cwd, parentName, wire) !== text) invalid();
  return { id, cwd, parentName, members: decoded };
}
