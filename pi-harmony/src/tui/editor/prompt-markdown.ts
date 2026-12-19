import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences } from "@earendil-works/pi-tui";

const ESC = "\x1b";
const BEL = "\x07";

type Span = {
  start: number;
  end: number;
  color?: ThemeColor;
  bold?: boolean;
  chip?: boolean;
  paste?: boolean;
};
type Chips = (text: string) => "attach" | "reference" | undefined;
type Fence = { marker: string; size: number };

const fenceAt = (line: string) => /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
// Pi uses APC, not CSI, for the hardware and fake cursor. Preserve the
// whole fake-cursor payload as well: Pi interprets it after we paint.
const ANSI = new RegExp(
  String.raw`(${ESC}\[[0-?]*[ -/]*[@-~]|${ESC}[\]_][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\))`,
  "gu",
);
const FAKE_CURSOR_START = ESC + "_pi:fc" + BEL;
const FAKE_CURSOR_END = ESC + "_pi:/fc" + BEL;
const CURSOR_GAP = new RegExp(
  String.raw` (?=(?:${ESC}\[[0-9;:]*m)*${ESC}_pi:c${BEL})`,
  "u",
);
const PASTE_ID = /^\[paste #(\d+)(?: \+\d+ lines| \d+ chars)?\]$/u;
const DRAFT_TOKEN =
  /\[paste #\d+(?: \+\d+ lines| \d+ chars)?\]|⟦[^⟦⟧\r\n]{0,200}(?:⟧|$)|(?<![^\s([{<`*~])[@$](?:"[^"\n]*(?:"(?:#(?:L|P)[0-9L-]*)?)?|[^\s⟦⟧]*)/gu;
const VARIATION = /[\u{E0100}-\u{E010F}]/gu;

function fenced(
  line: string,
  previous: Fence | undefined,
): { next?: Fence; border: boolean; code: boolean } {
  const delimiter = fenceAt(line);
  if (previous) {
    if (
      delimiter &&
      delimiter[1]![0] === previous.marker &&
      delimiter[1]!.length >= previous.size &&
      !delimiter[2]!.trim()
    )
      return { border: true, code: false };
    return { next: previous, border: false, code: true };
  }
  if (!delimiter || (delimiter[1]![0] === "`" && delimiter[2]!.includes("`")))
    return { border: false, code: false };
  return {
    next: { marker: delimiter[1]![0]!, size: delimiter[1]!.length },
    border: true,
    code: false,
  };
}

function markdownSpans(line: string, state: ReturnType<typeof fenced>): Span[] {
  if (state.border || state.code)
    return [
      {
        start: 0,
        end: line.length,
        color: state.border ? "mdCodeBlockBorder" : "mdCodeBlock",
      },
    ];
  const spans: Span[] = [];
  const heading = /^ {0,3}#{1,6}(?=\s|$)/u.exec(line);
  const block = !heading && /^\s*(?:>+|[-*+]|\d{1,9}[.)])(?=\s|$)/u.exec(line);
  if (heading)
    spans.push({ start: 0, end: line.length, color: "mdHeading", bold: true });
  if (block)
    spans.push({
      start: 0,
      end: block[0].length,
      color: block[0].includes(">") ? "mdQuoteBorder" : "mdListBullet",
    });
  const inline =
    /(?<!\\)(?:(`+)(?!`)[^`\n][\s\S]*?(?<!`)\1(?!`)|!?\[[^\]\n]+\]\([^()\n]+\)|(\*\*|__|~~)(?=\S).*?(?<=\S)\2|(?<!\w)(\*|_)(?=\S)[^*_\n]+(?<=\S)\3(?!\w))/gu;
  // An underscore or backtick in a file name is not a Markdown delimiter.
  const prose = line
    .slice(0, 4096)
    .replace(DRAFT_TOKEN, (token) => "x".repeat(token.length));
  for (const match of prose.matchAll(inline)) {
    const start = match.index;
    spans.push({
      start,
      end: start + match[0].length,
      color: match[1]
        ? "mdCode"
        : match[0].includes("](")
          ? "mdLink"
          : "accent",
      bold: Boolean(match[2]),
    });
  }
  return spans;
}

interface VisualRow {
  logicalLine: number;
  startCol: number;
  text: string;
}

/** Paint only visible source characters, after Pi has wrapped and placed its
 * editor. Syntax, cursor escapes, input contents and widths remain unchanged. */
export function promptHighlighter(
  theme: Pick<Theme, "fg" | "bold">,
  chips: Chips,
) {
  let cached: readonly string[] | undefined;
  let syntax: Span[][] = [];
  return (
    row: string,
    visual: VisualRow,
    lines: readonly string[],
    pastes?: { has(id: number): boolean },
    hardwareCursor = false,
  ): string => {
    if (cached !== lines) {
      cached = lines;
      let state: Fence | undefined;
      let budget = 32_768;
      const command = /^\s*[!/]/u.test(lines[0] ?? "");
      syntax = lines.slice(0, 512).map((line) => {
        budget -= line.length + 1;
        if (command || budget < 0) return [];
        const kind = fenced(line, state);
        state = kind.next;
        return markdownSpans(line, kind);
      });
    }
    const logical = lines[visual.logicalLine];
    if (!logical || !visual.text) return row;
    const plain = stripTerminalSequences(row);
    const origin = plain.indexOf(visual.text);
    if (origin < 0) return row;
    const spans = [...(syntax[visual.logicalLine] ?? [])];
    for (const match of logical.matchAll(DRAFT_TOKEN)) {
      const token = match[0];
      const kind =
        token.startsWith("⟦") && token.endsWith("⟧") ? chips(token) : undefined;
      const pasteId = token.startsWith("[paste #")
        ? PASTE_ID.exec(token)?.[1]
        : undefined;
      const paste =
        pasteId !== undefined && pastes?.has(Number(pasteId)) === true;
      const color = paste
        ? "mdLink"
        : kind === "attach"
          ? "borderAccent"
          : kind === "reference"
            ? "accent"
            : undefined;
      spans.push({
        start: match.index,
        end: match.index + token.length,
        color,
        chip: Boolean(kind),
        paste,
      });
    }
    const start = visual.startCol;
    const end = start + visual.text.length;
    const visible = spans.filter(
      (span) => span.end > start && span.start < end,
    );
    if (!visible.some((span) => span.color)) return row;
    const bounds = [
      ...new Set([
        start,
        end,
        ...visible.flatMap((span) => [
          Math.max(start, span.start),
          Math.min(end, span.end),
        ]),
      ]),
    ].sort((a, b) => a - b);
    const segments = row.split(ANSI);
    if (
      segments.some((part, index) => index % 2 === 0 && part.includes("\x1b"))
    )
      return row;
    let column = 0;
    let inCursor = false;
    let closedCursor = false;
    let pasteGap = false;
    const paintedRow = segments
      .map((part, index) => {
        if (index % 2) {
          if (part === FAKE_CURSOR_START) {
            inCursor = true;
            const value = segments[index + 1]!;
            const offset = start + column - origin;
            if (
              segments[index + 2] === FAKE_CURSOR_END &&
              visible.some(
                (span) =>
                  span.paste &&
                  span.start === offset &&
                  span.end === offset + value.length,
              )
            ) {
              closedCursor = true;
              return "";
            }
          }
          if (part === FAKE_CURSOR_END) {
            inCursor = false;
            if (closedCursor) {
              closedCursor = false;
              return "";
            }
          }
          return part;
        }
        const offset = start + column - origin;
        column += part.length;
        if (inCursor) {
          if (!closedCursor) return part;
          // Keep Pi's insertion point before the token. In software mode
          // mark the gap, or use a thin underline if there is no free cell.
          const software =
            !hardwareCursor && segments[index - 3] === CURSOR_MARKER;
          // A space in the editor's padding is not part of the draft.
          pasteGap =
            software &&
            offset > start &&
            logical[offset - 1] === " " &&
            CURSOR_GAP.test(row);
          return software && !pasteGap
            ? theme.fg("accent", "\x1b[4m[" + "\x1b[24m") +
                theme.fg("mdLink", part.slice(1))
            : theme.fg("mdLink", part);
        }
        let painted = "";
        let cursor = 0;
        for (let i = 0; i < bounds.length - 1; i++) {
          const from = Math.max(0, bounds[i]! - offset);
          const to = Math.min(part.length, bounds[i + 1]! - offset);
          if (from >= to) continue;
          painted += part.slice(cursor, from);
          const style = visible.findLast(
            (span) => span.start <= offset + from && span.end >= offset + to,
          );
          const value = part.slice(from, to);
          painted += !style?.color
            ? value
            : theme.fg(
                style.color,
                style.chip
                  ? value.replace(VARIATION, "")
                  : style.bold
                    ? theme.bold(value)
                    : value,
              );
          cursor = to;
        }
        return painted + part.slice(cursor);
      })
      .join("");
    return pasteGap
      ? paintedRow.replace(CURSOR_GAP, "\x1b[7m \x1b[27m")
      : paintedRow;
  };
}
