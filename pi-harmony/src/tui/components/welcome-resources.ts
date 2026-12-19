import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import { centerWelcomeLine, insetWelcomeRows } from "./welcome.ts";

type Colors = Pick<Theme, "fg">;
const section = /^\[(Context|Skills|Prompts|Extensions)\]$/u;
const clean = (line: string) => stripVTControlCharacters(line).trim();

type Resource = { heading: string; names: string[] };

function resourceName(heading: string, text: string): string {
  const parts = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .split(/[\\/]/u)
    .filter(Boolean);
  const last = parts.at(-1) ?? "";
  if (
    (heading === "Skills" && /^skill\.md$/iu.test(last)) ||
    (heading === "Extensions" && /^index\.[cm]?[jt]sx?$/iu.test(last))
  )
    return parts.at(-2) ?? last;
  return last;
}

/** Pi renders the inventory at its original width-independent names first.
 * Flatten known path lists, but forward everything else (including warnings). */
function inventory(
  lines: readonly string[],
  expanded: boolean,
): { groups: Resource[]; remainder: string[] } {
  const groups: Resource[] = [];
  const remainder: string[] = [];
  for (let i = 0; i < lines.length;) {
    const row = lines[i++]!;
    const heading = section.exec(clean(row))?.[1];
    if (!heading) {
      remainder.push(row);
      continue;
    }
    const values: string[] = [];
    while (i < lines.length) {
      const next = clean(lines[i]!);
      if (!next || next.startsWith("[")) break;
      values.push(next);
      i++;
    }
    const labels = expanded
      ? values.filter(
          (next) =>
            heading === "Context" ||
            !/^(?:project|user|path|(?:npm|git):.+)$/u.test(next),
        )
      : values
          .join(" ")
          .split(",")
          .map((value) => value.trim());
    const names = [
      ...new Set(
        labels.map((label) => resourceName(heading, label)).filter(Boolean),
      ),
    ];
    if (names.length) groups.push({ heading, names });
  }
  return { groups, remainder };
}

export function renderNamedStartupResources(
  lines: readonly string[],
  width: number,
  theme: Colors,
  expanded: boolean,
  columns?: number,
): readonly string[] {
  const { groups, remainder } = inventory(lines, expanded);
  if (!groups.length) return lines;
  const rendered: string[] = [];
  const start = remainder.findIndex((line) => clean(line) !== "");
  if (expanded || columns === undefined) {
    for (const { heading, names } of groups) {
      if (rendered.length) rendered.push("");
      rendered.push(
        theme.fg("mdHeading", "[" + heading + "]"),
        ...wrapTextWithAnsi(
          theme.fg("muted", names.join("  ·  ")),
          Math.max(1, width - 2),
        ).map((row) => "  " + row),
      );
    }
    const tail = start === -1 ? [] : ["", ...remainder.slice(start)];
    return [...rendered, ...tail];
  }
  const separator = theme.fg("dim", "  ·  ");
  let current = "";
  for (const { heading, names } of groups) {
    const details =
      heading === "Skills" ? String(names.length) : names.join(", ");
    const field = truncateToWidth(
      theme.fg("mdHeading", heading + ": ") + theme.fg("muted", details),
      Math.max(1, Math.floor(width / 2)),
    );
    if (current && visibleWidth(current + separator + field) > width) {
      rendered.push(centerWelcomeLine(current, columns));
      current = "";
    }
    current += (current ? separator : "") + field;
  }
  if (current) rendered.push(centerWelcomeLine(current, columns));
  return [
    ...rendered,
    ...(start === -1
      ? []
      : ["", ...centerWelcomeBlock(remainder.slice(start), width, columns)]),
  ];
}

export function compactWelcomeResources(
  lines: readonly string[],
  width: number,
  columns: number,
  theme: Colors,
): readonly string[] {
  return renderNamedStartupResources(lines, width, theme, false, columns);
}

/** Move Pi's native lines together, preserving spaces that show list nesting. */
export function centerWelcomeBlock(
  lines: readonly string[],
  width: number,
  columns: number,
): readonly string[] {
  const rows = lines.flatMap((line) => {
    const used = visibleWidth(stripVTControlCharacters(line).trimEnd());
    if (!used) return [""];
    const text = sliceByColumn(line, 0, used, true);
    return used > width ? wrapTextWithAnsi(text, width) : [text];
  });
  const widest = rows.reduce(
    (max, line) => Math.max(max, visibleWidth(line)),
    0,
  );
  const pad = " ".repeat(Math.max(0, Math.floor((columns - widest) / 2)));
  return rows.map((line) => (line ? pad + line : ""));
}

export type WelcomeFrame = { width: number; left: number };

/** Center one-line notices; align multi-line output and expanded notices to
 * the common frame. Slice by terminal cells so color and Unicode survive. */
export function formatWelcomeNotice(
  lines: readonly string[],
  frame: WelcomeFrame,
  columns: number,
  padding: number,
  alignLeft: boolean,
): readonly string[] {
  const rows = lines.map((line) => {
    const used = visibleWidth(stripVTControlCharacters(line).trimEnd());
    return used > padding
      ? sliceByColumn(
          line,
          padding,
          Math.min(frame.width, used - padding),
          true,
        )
      : "";
  });
  return alignLeft || rows.filter(Boolean).length > 1
    ? insetWelcomeRows(rows, frame.left)
    : rows.map((row) => (row ? centerWelcomeLine(row, columns) : ""));
}
