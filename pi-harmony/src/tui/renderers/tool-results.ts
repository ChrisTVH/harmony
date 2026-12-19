import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";

const PREVIEW_ROWS = 10;
const MAX_JSON_CHARS = 512 * 1024;
const DISCOVERY_ROWS = 500;
type Tone = "accent" | "muted" | "toolOutput" | "warning" | "success";
interface Row {
  text: string;
  tone?: Tone;
  lineNumber?: string;
}
interface Layout {
  header?: Row;
  rows: Row[];
  footer?: Row[];
}
type RecordValue = Record<string, unknown>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;

const supported = new Set([
  "harmony_ls",
  "harmony_script_list",
  "harmony_find",
  "harmony_grep",
  "harmony_read",
  "harmony_script_read",
  "harmony_status",
  "harmony_plan",
  "harmony_notepad",
  "harmony_todo",
  "harmony_knowledge_search",
  "harmony_memory",
  "harmony_ask_question",
  "harmony_scratch",
  "harmony_execute",
  "harmony_code_job",
  "harmony_exec_command",
  "harmony_write_stdin",
  "harmony_terminal_status",
  "harmony_websearch",
  "harmony_webfetch",
  "harmony_delegate",
]);

const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const displayField = (text: string): string =>
  text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => "\\u{" + char.codePointAt(0)!.toString(16) + "}",
  );
const title = (text: string): Row => ({ text, tone: "accent" });
const note = (text: string): Row => ({ text, tone: "warning" });
const amount = (n: number, singular: string, plural = singular + "s") =>
  n + " " + (n === 1 ? singular : plural);
const mcpResourceNames = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
const isMcpName = (name: string): boolean =>
  name.startsWith("mcp__") || mcpResourceNames.has(name);
const folderKinds = new Set(["directory", "file", "symlink", "other"]);

function directory(value: RecordValue): Layout | undefined {
  if (
    typeof value.path !== "string" ||
    !Array.isArray(value.entries) ||
    value.entries.length > DISCOVERY_ROWS ||
    !count(value.skipped_non_utf8) ||
    !(value.next_after === null || typeof value.next_after === "string")
  )
    return;
  const rows: Row[] = [];
  for (const entry of value.entries) {
    if (
      !record(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.kind !== "string" ||
      !folderKinds.has(entry.kind)
    )
      return;
    const name = displayField(entry.name);
    if (entry.kind === "directory")
      rows.push({ text: name + "/", tone: "accent" });
    else if (entry.kind === "symlink")
      rows.push({ text: name + "  (symlink)", tone: "muted" });
    else if (entry.kind === "other") rows.push({ text: name + "  (other)" });
    else rows.push({ text: name });
  }
  const footer: Row[] = [];
  if (value.skipped_non_utf8)
    footer.push(
      note(
        amount(
          value.skipped_non_utf8,
          "non-UTF-8 name skipped",
          "non-UTF-8 names skipped",
        ),
      ),
    );
  if (value.next_after !== null)
    footer.push({
      text:
        "Next page after: " + displayField(JSON.stringify(value.next_after)),
      tone: "muted",
    });
  return {
    header: title(
      displayField(value.path) +
        " · " +
        amount(rows.length, "entry", "entries"),
    ),
    rows: rows.length
      ? rows
      : [{ text: "Empty directory page", tone: "muted" }],
    footer,
  };
}

function find(value: RecordValue): Layout | undefined {
  if (
    !strings(value.paths) ||
    value.paths.length > DISCOVERY_ROWS ||
    typeof value.truncated !== "boolean"
  )
    return;
  return {
    header: title(amount(value.paths.length, "matching file")),
    rows: value.paths.map((path) => ({ text: displayField(path) })),
    footer: value.truncated
      ? [note("Results truncated. Narrow the search to see more.")]
      : [],
  };
}

function snippet(
  value: unknown,
): value is { text: string; line_truncated: boolean } {
  return (
    record(value) &&
    typeof value.text === "string" &&
    typeof value.line_truncated === "boolean"
  );
}
function snippetText(line: { text: string; line_truncated: boolean }): string {
  return displayField(line.text) + (line.line_truncated ? "  [excerpt]" : "");
}
function grep(value: RecordValue, expanded: boolean): Layout | undefined {
  if (
    !Array.isArray(value.matches) ||
    value.matches.length > DISCOVERY_ROWS ||
    !count(value.skipped_files) ||
    typeof value.truncated !== "boolean"
  )
    return;
  const rows: Row[] = [];
  let hasContext = false;
  for (const match of value.matches) {
    if (
      !record(match) ||
      typeof match.path !== "string" ||
      !count(match.line) ||
      match.line < 1 ||
      !snippet(match.match) ||
      !Array.isArray(match.before) ||
      match.before.length > 5 ||
      !match.before.every(snippet) ||
      !Array.isArray(match.after) ||
      match.after.length > 5 ||
      !match.after.every(snippet)
    )
      return;
    const location = displayField(match.path) + ":" + match.line;
    rows.push({ text: location + "  " + snippetText(match.match) });
    hasContext ||= match.before.length + match.after.length > 0;
    if (expanded) {
      for (const line of match.before)
        rows.push({ text: "  Before │ " + snippetText(line), tone: "muted" });
      for (const line of match.after)
        rows.push({ text: "  After  │ " + snippetText(line), tone: "muted" });
    }
  }
  const footer: Row[] = [];
  if (value.skipped_files)
    footer.push(
      note(amount(value.skipped_files, "file skipped", "files skipped")),
    );
  if (value.truncated)
    footer.push(note("Results truncated. Narrow the search to see more."));
  return {
    header: title(amount(value.matches.length, "match", "matches")),
    rows,
    footer:
      !expanded && hasContext
        ? [
            ...footer,
            { text: "Context available in expanded view", tone: "muted" },
          ]
        : footer,
  };
}

function prettyLabel(key: string): string {
  const label = displayField(key).replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function structure(
  value: RecordValue | unknown[],
  labelKey = prettyLabel,
): Layout | undefined {
  const rows: Row[] = [];
  const write = (data: unknown, depth: number, label: string): boolean => {
    if (depth > 20 || rows.length > 8192) return false;
    const indent = "  ".repeat(depth);
    if (data === null || typeof data !== "object") {
      // Do not display a rounded integer or a number parsed as infinity.
      if (
        typeof data === "number" &&
        (!Number.isFinite(data) ||
          (Number.isInteger(data) && !Number.isSafeInteger(data)))
      )
        return false;
      const text =
        typeof data === "string" ? data : (JSON.stringify(data) ?? "");
      const lines = text.split("\n").map(displayField);
      if (rows.length + lines.length > 8192) return false;
      rows.push({ text: indent + label + (lines[0] ?? "") });
      for (const line of lines.slice(1))
        rows.push({ text: indent + "  " + line });
      return true;
    }
    const entries = Array.isArray(data)
      ? data.map((item, index) => [String(index + 1), item] as const)
      : Object.entries(data);
    if (!entries.length) {
      rows.push({
        text: indent + label + (Array.isArray(data) ? "(none)" : "(empty)"),
        tone: "muted",
      });
      return true;
    }
    if (label) rows.push({ text: indent + label.trimEnd(), tone: "accent" });
    return entries.every(([key, item]) =>
      write(item, depth + Number(Boolean(label)), labelKey(key) + ": "),
    );
  };
  return write(value, 0, "") ? { rows } : undefined;
}

function structuredOutput(
  tool: string,
  text: string,
  expanded: boolean,
): Layout | undefined {
  if (text.length > MAX_JSON_CHARS || !/^\s*[[{]/u.test(text)) return;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (!record(value) && !Array.isArray(value)) return;
  if (record(value)) {
    if (tool === "harmony_ls" || tool === "harmony_script_list")
      return directory(value);
    if (tool === "harmony_find") return find(value);
    if (tool === "harmony_grep") return grep(value, expanded);
    if (
      tool === "harmony_status" &&
      typeof value.ready === "boolean" &&
      count(value.protocol_version)
    ) {
      return {
        rows: [
          {
            text: value.ready
              ? "Harmony backend ready"
              : "Harmony backend unavailable",
            tone: value.ready ? "success" : "warning",
          },
          {
            text: "Protocol version: " + value.protocol_version,
            tone: "muted",
          },
        ],
      };
    }
  }
  // Format only published text. Never consult details, receipts' delivery
  // buffers, or model-facing transcripts to reconstruct a hidden result.
  return structure(value);
}

function plainOutput(text: string, numbered: boolean): Layout {
  const plain = stripVTControlCharacters(text).replace(/\r/g, "");
  return {
    rows: plain.split("\n").map((line) => {
      const safe = displayField(line.replaceAll("\t", "    "));
      const match = numbered ? /^(\d+:) (.*)$/u.exec(safe) : undefined;
      return match ? { lineNumber: match[1], text: match[2]! } : { text: safe };
    }),
  };
}

function paint(theme: Pick<Theme, "fg">, row: Row, isError: boolean): string {
  return (
    (row.lineNumber ? theme.fg("muted", row.lineNumber + " ") : "") +
    theme.fg(isError ? "error" : (row.tone ?? "toolOutput"), row.text)
  );
}

/** Format complete, published JSON text from MCP, including mixed JSON/image
 * results. Pi still owns inline images and their textual placeholders. */
export function mcpResultRenderer(
  tool: string,
  native: RenderResult | undefined,
): RenderResult | undefined {
  if (!native || !isMcpName(tool)) return;
  return (result, options, theme, context) => {
    const nativeContext = { ...context, lastComponent: undefined };
    const fallback = () => native(result, options, theme, nativeContext);
    if (
      context.isError ||
      options.isPartial ||
      (record(result.details) &&
        typeof result.details.fullOutputPath === "string")
    )
      return fallback();
    const text = result.content.filter((block) => block.type === "text");
    const images = result.content.filter((block) => block.type === "image");
    if (
      text.length !== 1 ||
      text.length + images.length !== result.content.length
    )
      return fallback();
    const block = text[0]!;
    if (block.text.length > MAX_JSON_CHARS || !/^\s*[[{]/u.test(block.text))
      return fallback();
    let value: unknown;
    try {
      value = JSON.parse(block.text);
    } catch {
      return fallback();
    }
    if (!record(value) && !Array.isArray(value)) return fallback();
    // Show the body before envelope metadata, without hiding any fields.
    const ok = record(value) ? value.ok : undefined;
    const envelope =
      typeof ok === "boolean" &&
      (Object.hasOwn(value, "result") || Object.hasOwn(value, "error"));
    const displayed = envelope
      ? Object.fromEntries(
          Object.entries(value).sort(
            ([a], [b]) =>
              Number(b === "result" || b === "error") -
              Number(a === "result" || a === "error"),
          ),
        )
      : value;
    const layout = structure(displayed, displayField);
    if (!layout) return fallback();
    layout.header = envelope
      ? ok
        ? { text: "MCP result", tone: "success" }
        : note("MCP result · unsuccessful")
      : title(
          Array.isArray(value)
            ? amount(value.length, "JSON item")
            : "JSON result",
        );
    const component = new Container();
    component.addChild(new Spacer(1));
    component.addChild(
      renderLayout(layout, options.expanded, theme, context, 6),
    );
    // Pi renders inline images from the original result. Only its text
    // renderer needs the image-only view so placeholders aren't lost.
    if (images.length)
      component.addChild(
        native({ ...result, content: images }, options, theme, nativeContext),
      );
    return component;
  };
}

function renderLayout(
  layout: Layout,
  expanded: boolean,
  theme: Theme,
  context: Parameters<RenderResult>[3],
  previewRows = PREVIEW_ROWS,
): ReturnType<RenderResult> {
  const output = (rows: Row[]) =>
    [
      ...(layout.header ? [layout.header] : []),
      ...rows,
      ...(layout.footer ?? []),
    ].map((row) => paint(theme, row, context.isError));
  const full = output(layout.rows).join("\n");
  if (expanded) return new Text(full, 0, 0);
  const lines = output(layout.rows.slice(0, previewRows));
  const omittedRows = layout.rows.length > previewRows;
  let cached: { width: number; lines: string[] } | undefined;
  return {
    render(width) {
      if (width <= 0) return [];
      if (cached?.width === width) return cached.lines;
      const clipped = lines.some((line) => visibleWidth(line) > width);
      // Pi wraps each row in the result box's background. The truncator's
      // full SGR resets would clear that background before the ellipsis.
      // These rows only set text color and intensity; reset just those.
      const ellipsis = theme.fg("muted", "…");
      const clip = (line: string) =>
        truncateToWidth(line, width, ellipsis).replaceAll(
          "\x1b[0m",
          "\x1b[22;39m",
        );
      const preview = lines.map(clip);
      if (omittedRows || clipped) {
        // Count visual rows using the same wrapping as expanded Text.
        const more = wrapTextWithAnsi(full, width).length - lines.length;
        const label = more > 0 ? amount(more, "more line") : "cropped text";
        const hint =
          theme.fg("muted", "… (" + label + ", ") +
          context.keyHint("app.tools.expand", "to expand") +
          theme.fg("muted", ")");
        preview.push(clip(hint));
      }
      cached = { width, lines: preview };
      return preview;
    },
    invalidate() {
      cached = undefined;
    },
  };
}

export function harmonyResultRenderer(tool: string): RenderResult | undefined {
  if (!supported.has(tool)) return;
  return (result, { expanded, isPartial }, theme, context) => {
    // Unsupported content must keep Pi's native rendering (including image
    // indicators). Pi catches renderer errors and uses its native result box.
    if (result.content.some((item) => item.type !== "text"))
      throw new Error("Use Pi’s native renderer for non-text results.");
    const text = result.content
      .map((item) => (item.type === "text" ? item.text : ""))
      .join("\n");
    if (!text) return new Text("", 0, 0);
    const layout =
      (!context.isError && !isPartial
        ? structuredOutput(tool, text, expanded)
        : undefined) ??
      plainOutput(
        text,
        !context.isError &&
          (tool === "harmony_read" || tool === "harmony_script_read"),
      );
    return renderLayout(layout, expanded, theme, context);
  };
}
