import {
  stripTerminalSequences,
  truncateToWidth,
  type AutocompleteItem,
  type AutocompleteProvider,
} from "@earendil-works/pi-tui";

export interface AttachmentCandidate {
  path: string;
  kind: "file" | "directory";
  /** Advisory only; actual type and access are verified outside the editor. */
  media?: "image" | "pdf" | "text" | "unsupported";
}
export interface AttachmentSelection extends AttachmentCandidate {
  mode: "reference" | "attach";
  range?: { start: number; end?: number };
  pdfView?: "text" | "image";
  page?: number;
}
interface AttachmentPicker {
  search(
    query: string,
    signal: AbortSignal,
  ): Promise<readonly AttachmentCandidate[]>;
  /** Present availability as an explanation, without granting or replacing runtime checks. */
  canAttach?(choice: AttachmentSelection): true | string;
  /** Register a live selection. Returning no token leaves the draft unchanged. */
  select(choice: AttachmentSelection): string | undefined;
}

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const QUOTED_PATH_CHAR = /[\s，．：；！？（）［］｛｝“”‘’…—]/u;
const MAX_QUERY = 4096;
const MAX_ITEMS = 36;
const IMAGE_CHIP_SELECTORS = /[\u{E0100}-\u{E010F}]/gu;

// Remove only Harmony's identity alphabet in the chip frame. Existing
// editor text can contain ordinary variation selectors outside a chip.
export function stripImageChipIdentity(text: string): string {
  return text.replace(/⟦[^⟦⟧\r\n]{1,200}(?:⟧|(?=\r?\n|$))/gu, (chip) =>
    chip.replace(IMAGE_CHIP_SELECTORS, ""),
  );
}

function label(value: string, cells: number): string {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}⟦⟧]/gu, " ").trim();
  return stripTerminalSequences(truncateToWidth(clean, cells, "…"));
}

function basename(path: string): string {
  return path.replace(/\/+$/u, "").split("/").at(-1) || "file";
}

function rangeLabel(range: AttachmentSelection["range"]): string {
  return range
    ? "#L" +
        range.start +
        (range.end === undefined || range.end === range.start
          ? ""
          : "-L" + range.end)
    : "";
}

export function attachmentChip(
  selection: AttachmentSelection,
  id: string,
): string {
  if (selection.media === "image" && selection.kind === "file") {
    if (!/^[0-9a-f]{1,24}$/u.test(id))
      throw new TypeError("Invalid image chip identity.");
    const name = [...basename(selection.path).replace(IMAGE_CHIP_SELECTORS, "")]
      .slice(0, 120)
      .join("");
    // Pi keeps the logical value in the editor, so two same-name images
    // remain distinct in the live draft without printing an ID or escape.
    const identity = String.fromCodePoint(
      ...[...id].map((hex) => 0xe0100 + Number.parseInt(hex, 16)),
    );
    return "⟦" + (label(name, 28) || "image") + identity + "⟧";
  }
  const kind =
    selection.mode === "reference"
      ? "Ref"
      : selection.kind === "directory"
        ? "Folder"
        : selection.media === "pdf"
          ? selection.pdfView === "image"
            ? "PDF page"
            : "PDF text"
          : selection.media === "text"
            ? "Text"
            : "File";
  return (
    "⟦" +
    kind +
    " " +
    label(id, 24) +
    " · " +
    (label(basename(selection.path), 28) || "file") +
    selectionSuffix(selection) +
    "⟧"
  );
}

function selectionSuffix(
  selection: Pick<AttachmentSelection, "range" | "page">,
): string {
  return selection.page === undefined
    ? rangeLabel(selection.range)
    : "#P" + selection.page;
}

interface Mention {
  prefix: string;
  mode: AttachmentSelection["mode"];
  query?: string;
  quote: "open" | "closed" | false;
  range?: AttachmentSelection["range"];
  page?: number;
}

/** Parse only the token at the cursor, including an unfinished quoted path.
 * The editor inserts labels as regular editable text, not durable authority. */
function mention(
  lines: string[],
  row: number,
  col: number,
): Mention | undefined {
  const line = lines[row];
  if (
    line === undefined ||
    col < 0 ||
    col > line.length ||
    /^\s*[!/]/u.test(lines[0] ?? "")
  )
    return;
  const scanStart = Math.max(0, col - MAX_QUERY - 32);
  const before =
    (scanStart ? line[scanStart - 1] : "") + line.slice(scanStart, col);
  const quoted =
    /(?:^|[\s([{<`，．：；！？（）［］｛｝“”‘’…—])(([@$])"([^"]*)("([^\s]*)?)?)$/u.exec(
      before,
    );
  const plain = quoted
    ? undefined
    : /(?:^|[\s([{<`，．：；！？（）［］｛｝“”‘’…—])(([@$])([^\s，．：；！？（）［］｛｝“”‘’…—]*))$/u.exec(
        before,
      );
  const match = quoted ?? plain;
  if (!match) return;
  const query = match[3] ?? "";
  const result: Mention = {
    prefix: match[1]!,
    mode: match[2] === "$" ? "attach" : "reference",
    quote: quoted ? (match[4] ? "closed" : "open") : false,
  };
  // Leave currency, shell interpolation and the removed @! alias as ordinary
  // text. A filesystem name starting with a digit can still be quoted.
  if (
    !quoted &&
    (result.mode === "attach"
      ? /^(?:\d|[{$])/u.test(query)
      : query.startsWith("!"))
  )
    return result;
  if (
    query.length > MAX_QUERY ||
    CONTROL.test(query) ||
    (!quoted && /["⟦⟧]/u.test(query))
  )
    return result;

  // Put the page or line suffix after a closing quote; inside is literal.
  const target = result.quote === "closed" ? (match[5] ?? "") : "";
  const suffix = /#(?:L(\d{1,9})(?:-L?(\d{1,9}))?|P(\d{1,9}))$/u.exec(
    result.quote ? target : query,
  );
  if (target && (!suffix || suffix.index !== 0)) return result;
  if (
    !target &&
    result.quote === false &&
    !suffix &&
    /#(?:L\d*[-\dL]*|P\d*)$/u.test(query)
  )
    return result;
  if (suffix?.[1]) {
    const start = Number(suffix[1]);
    const end = suffix[2] === undefined ? undefined : Number(suffix[2]);
    if (start < 1 || (end !== undefined && end < start)) return result;
    result.range = { start, end: end ?? start };
  } else if (suffix?.[3]) {
    const page = Number(suffix[3]);
    if (page < 1) return result;
    result.page = page;
  }
  result.query =
    suffix && !target && result.quote === false
      ? query.slice(0, suffix.index)
      : query;
  if (suffix && !result.query) result.query = undefined;
  return result;
}

type Choice =
  | { candidate: AttachmentCandidate; mode: "browse" }
  | { selection: AttachmentSelection; mode: "pick" }
  | { mode: "unavailable" };

function usable(candidate: AttachmentCandidate): boolean {
  // Keep the UI's generated path tokens unambiguous without checking permissions here.
  return (
    typeof candidate.path === "string" &&
    candidate.path.length > 0 &&
    candidate.path.length <= MAX_QUERY &&
    !CONTROL.test(candidate.path) &&
    (candidate.kind === "file" || candidate.kind === "directory")
  );
}

function browseText(m: Mention, path: string): string | undefined {
  if (path.includes('"')) return;
  const directory = path.replace(/\/+$/u, "") + "/";
  const mark = m.mode === "attach" ? "$" : "@";
  return (
    mark +
    (m.quote ||
    QUOTED_PATH_CHAR.test(directory) ||
    (m.mode === "attach" && /^\d/u.test(directory))
      ? '"'
      : "") +
    directory
  );
}

/** Harmony owns @ references and $ attachments. Non-mention completions
 * remain owned by the preceding provider, including slash and shell input. */
export function attachmentAutocomplete(
  base: AutocompleteProvider,
  picker: AttachmentPicker,
): AutocompleteProvider {
  const issued = new WeakMap<
    AutocompleteItem,
    {
      choice: Choice;
      prefix: string;
      signal: AbortSignal;
      line: string;
      row: number;
      col: number;
    }
  >();
  return {
    triggerCharacters: [
      ...new Set([...(base.triggerCharacters ?? []), "@", "$"]),
    ],
    shouldTriggerFileCompletion(lines, row, col) {
      return (
        mention(lines, row, col) !== undefined ||
        (base.shouldTriggerFileCompletion?.(lines, row, col) ?? true)
      );
    },
    async getSuggestions(lines, row, col, options) {
      const m = mention(lines, row, col);
      if (!m) return base.getSuggestions(lines, row, col, options);
      if (m.query === undefined || options.signal.aborted) return null;
      let candidates: readonly AttachmentCandidate[];
      try {
        candidates = await picker.search(m.query, options.signal);
      } catch {
        return null;
      }
      if (options.signal.aborted) return null;
      const items: AutocompleteItem[] = [];
      const seen = new Set<string>();
      const push = (choice: Choice, headline: string, description: string) => {
        if (items.length >= MAX_ITEMS) return;
        const item = {
          value: "harmony-attachment:" + items.length,
          label: headline,
          description,
        };
        issued.set(item, {
          choice,
          prefix: m.prefix,
          signal: options.signal,
          line: lines[row]!,
          row,
          col,
        });
        items.push(item);
      };
      const attach = (
        selection: AttachmentSelection,
        name: string,
        description: string,
        headline = "Attach " + name,
      ) => {
        const available =
          selection.media === "unsupported"
            ? "File type cannot be attached"
            : (picker.canAttach?.(selection) ?? true);
        if (available === true)
          push({ mode: "pick", selection }, headline, description);
        else
          push(
            { mode: "unavailable" },
            "Unavailable · " + name,
            label(available, 75),
          );
      };
      for (const candidate of candidates) {
        if (items.length >= MAX_ITEMS) break;
        if (
          !usable(candidate) ||
          seen.has(candidate.path) ||
          (m.range && candidate.media !== "text") ||
          (m.page && candidate.media !== "pdf")
        )
          continue;
        seen.add(candidate.path);
        const name = label(basename(candidate.path), 30);
        const location = label(candidate.path, 63);
        if (
          candidate.kind === "directory" &&
          !m.range &&
          !m.page &&
          browseText(m, candidate.path)
        ) {
          push({ candidate, mode: "browse" }, "Browse " + name + "/", location);
        }
        const extra = m.range
          ? { range: m.range }
          : m.page
            ? { page: m.page }
            : {};
        if (m.mode === "reference") {
          push(
            {
              mode: "pick",
              selection: { ...candidate, mode: "reference", ...extra },
            },
            "Reference " + name,
            "Path only · " + location + selectionSuffix(m),
          );
          continue;
        }
        if (candidate.media === "pdf") {
          const page = m.page ?? 1;
          const textLabel =
            m.page === undefined ? "PDF text" : "PDF text page " + page;
          const imageLabel = "PDF page " + page;
          attach(
            { ...candidate, mode: "attach", pdfView: "text", page },
            name,
            "Extracted page " + page + " text · " + location,
            "Attach " + textLabel + " · " + name,
          );
          attach(
            { ...candidate, mode: "attach", pdfView: "image", page },
            imageLabel + " · " + name,
            "Rendered as image · " + location,
            "Attach " + imageLabel + " · " + name,
          );
        } else {
          const format =
            candidate.kind === "directory"
              ? "Immediate listing"
              : candidate.media === "image"
                ? "Image"
                : "File content";
          attach(
            { ...candidate, mode: "attach", ...extra },
            name,
            format + " · " + location + rangeLabel(m.range),
          );
        }
      }
      return items.length ? { prefix: m.prefix, items } : null;
    },
    applyCompletion(lines, row, col, item, prefix) {
      const found = issued.get(item);
      const unchanged = { lines, cursorLine: row, cursorCol: col };
      if (!found)
        return item.value.startsWith("harmony-attachment:")
          ? unchanged
          : base.applyCompletion(lines, row, col, item, prefix);
      const m = mention(lines, row, col);
      if (
        !m ||
        m.prefix !== prefix ||
        found.prefix !== prefix ||
        found.signal.aborted ||
        found.row !== row ||
        found.col !== col ||
        found.line !== lines[row]
      )
        return unchanged;
      const line = lines[row]!;
      const start = col - prefix.length;
      const tail = line.slice(col);
      const after =
        m.quote === "open" && tail.startsWith('"') ? tail.slice(1) : tail;
      const choice = found.choice;
      if (
        choice.mode === "unavailable" ||
        (choice.mode === "pick" &&
          choice.selection.mode === "attach" &&
          (picker.canAttach?.(choice.selection) ?? true) !== true)
      )
        return unchanged;
      const value =
        choice.mode === "browse"
          ? browseText(m, choice.candidate.path)
          : picker.select(choice.selection);
      if (!value || CONTROL.test(value)) return unchanged;
      const addition =
        value + (choice.mode === "pick" && !/^\s/u.test(after) ? " " : "");
      const next = [...lines];
      next[row] = line.slice(0, start) + addition + after;
      return {
        lines: next,
        cursorLine: row,
        cursorCol: start + addition.length,
      };
    },
  };
}
