import { Buffer } from "node:buffer";
import { ScratchError } from "./errors.ts";
import { scratchDirectory, type ScratchStore } from "./store.ts";

export type ScratchReadRange = {
  offset?: number;
  limit?: number;
  page?: number;
  line_byte_offset?: number;
};
type Listing = { after?: string; limit?: number };
type Search = { pattern: string; limit?: number };
type Grep = Search & {
  include?: string;
  literal?: boolean;
  ignore_case?: boolean;
  context?: number;
};

const lines = (text: string) =>
  text ? text.replace(/\r?\n$/u, "").split(/\r?\n/u) : [];
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const MAX_MATCH_BYTES = 8192;

export async function readScratch(
  store: ScratchStore,
  path: string,
  input: ScratchReadRange,
  limit: number,
) {
  checkRange(input, limit);
  return pageScratchText(path, await store.read(path), input, limit);
}

function checkRange(input: ScratchReadRange, limit: number) {
  if (
    input.page !== undefined ||
    input.line_byte_offset !== undefined ||
    input.offset === 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 2000
  )
    throw new ScratchError("invalid");
}

export function pageScratchText(
  path: string,
  text: string,
  input: ScratchReadRange,
  limit: number,
) {
  checkRange(input, limit);
  const content = lines(text);
  const start =
    input.offset === undefined
      ? 0
      : input.offset > 0
        ? input.offset - 1
        : Math.max(0, content.length + input.offset);
  const selected = content.slice(start, start + limit);
  return {
    kind: "untrusted_scratch_text",
    path,
    offset: start + 1,
    lines: selected,
    next:
      start + selected.length < content.length
        ? start + selected.length + 1
        : null,
  };
}

export async function listScratch(
  store: ScratchStore,
  path: string,
  input: Listing,
) {
  const dir = scratchDirectory(path);
  const names = new Map<string, "directory" | "file">();
  for (const file of await store.list()) {
    if (file.path === dir) throw new ScratchError("path");
    if (!file.path.startsWith(dir + "/")) continue;
    const [name, ...more] = file.path.slice(dir.length + 1).split("/");
    names.set(name!, more.length ? "directory" : "file");
  }
  const limit = input.limit ?? 200;
  const after = input.after ?? "";
  const sorted = [...names]
    .filter(([name]) => compare(name, after) > 0)
    .sort(([a], [b]) => compare(a, b));
  const entries = sorted
    .slice(0, limit)
    .map(([name, kind]) => ({ name, kind }));
  return {
    path: dir,
    entries,
    skipped_non_utf8: 0,
    next_after: sorted.length > limit ? (entries.at(-1)?.name ?? null) : null,
  };
}

function pathMatcher(pattern: string): (relative: string) => boolean {
  if (pattern.length > 256 || !pattern || /[^a-zA-Z0-9_./*?-]/u.test(pattern))
    throw new ScratchError("glob");
  const parts = pattern.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw new ScratchError("glob");
  const segment = (value: string, rule: string): boolean => {
    let reached = new Uint8Array(value.length + 1);
    reached[0] = 1;
    for (const char of rule) {
      const next = new Uint8Array(reached.length);
      if (char === "*") next[0] = reached[0]!;
      for (let i = 1; i <= value.length; i++) {
        next[i] =
          char === "*"
            ? reached[i] || next[i - 1]!
            : Number((char === "?" || char === value[i - 1]) && reached[i - 1]);
      }
      reached = next;
    }
    return reached[value.length] === 1;
  };
  return (relative) => {
    const names = relative.split("/");
    if (parts.length === 1) return segment(names.at(-1)!, pattern);
    let reached = new Uint8Array(names.length + 1);
    reached[0] = 1;
    for (const part of parts) {
      const next = new Uint8Array(reached.length);
      if (part === "**") next[0] = reached[0]!;
      for (let i = 1; i <= names.length; i++) {
        next[i] =
          part === "**"
            ? reached[i] || next[i - 1]!
            : Number(reached[i - 1] && segment(names[i - 1]!, part));
      }
      reached = next;
    }
    return reached[names.length] === 1;
  };
}

export async function findScratch(
  store: ScratchStore,
  path: string,
  input: Search,
) {
  const dir = scratchDirectory(path);
  const matches = pathMatcher(input.pattern);
  const paths = (await store.list())
    .map((entry) => entry.path)
    .filter(
      (file) =>
        file.startsWith(dir + "/") && matches(file.slice(dir.length + 1)),
    )
    .sort(compare);
  const limit = input.limit ?? 100;
  return { paths: paths.slice(0, limit), truncated: paths.length > limit };
}

/** Limit snippets by UTF-8 bytes, without splitting an astral character. */
function excerpt(text: string, limit: number, start = 0) {
  const bytes = Buffer.from(text);
  let from = Math.min(start, bytes.length);
  while (from && from < bytes.length && (bytes[from]! & 0xc0) === 0x80) from--;
  let to = Math.min(from + limit, bytes.length);
  while (to > from && to < bytes.length && (bytes[to]! & 0xc0) === 0x80) to--;
  return {
    text: bytes.subarray(from, to).toString("utf8"),
    line_truncated: from > 0 || to < bytes.length,
  };
}

function matchByte(
  text: string,
  foldedIndex: number,
  ignoreCase: boolean,
): number {
  if (!ignoreCase) return Buffer.byteLength(text.slice(0, foldedIndex));
  let folded = 0;
  let bytes = 0;
  for (const char of text) {
    folded += char.toLowerCase().length;
    if (folded > foldedIndex) break;
    bytes += Buffer.byteLength(char);
  }
  return bytes;
}

export async function grepScratch(
  store: ScratchStore,
  path: string,
  input: Grep,
) {
  if (input.literal !== true) throw new ScratchError("literal");
  const includes =
    input.include === undefined ? () => true : pathMatcher(input.include);
  const root = scratchDirectory(path);
  const files = await store.searchText(root, includes);
  const fold = (value: string) =>
    input.ignore_case ? value.toLowerCase() : value;
  const term = fold(input.pattern);
  const context = input.context ?? 0;
  const limit = input.limit ?? 100;
  const matches = [];
  let bytes = 0;
  for (const file of files) {
    const rows = lines(file.text);
    const line = (text: string) => excerpt(text, 128);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const index = fold(row).indexOf(term);
      if (index < 0) continue;
      const offset = matchByte(row, index, input.ignore_case === true);
      const match = {
        path: file.path,
        line: i + 1,
        match: excerpt(row, 768, Math.max(0, offset - 96)),
        before: rows.slice(Math.max(0, i - context), i).map(line),
        after: rows.slice(i + 1, i + 1 + context).map(line),
      };
      const size = Buffer.byteLength(JSON.stringify(match));
      if (matches.length >= limit || bytes + size > MAX_MATCH_BYTES) {
        return { matches, skipped_files: 0, truncated: true };
      }
      bytes += size;
      matches.push(match);
    }
  }
  return { matches, skipped_files: 0, truncated: false };
}
