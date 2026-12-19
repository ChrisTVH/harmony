import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { splitAsideBranch } from "./tree-prefix.ts";

export const ASIDE_WIDTH = 32;
const COMPACT_COLUMNS = 120;
const MIN_ROWS = 24;
const MAX_SECTIONS = 9;
const MAX_ROWS = 16;
type Colors = Pick<Theme, "bold" | "fg">;

export type AsideRows = readonly { label: string; rows: readonly string[] }[];

export function asideFits(width: number, height: number): boolean {
  return width > COMPACT_COLUMNS && height >= MIN_ROWS;
}

const plain = (text: string) =>
  text
    .slice(0, 512)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
    .trim();

type DisplayRow = { label: string; prefix?: string };
function displayRows(values: readonly string[], tree: boolean): DisplayRow[] {
  const rows: DisplayRow[] = [];
  let previousDepth = -1;
  let omittedAt: number | undefined;
  for (const value of values.slice(0, MAX_ROWS)) {
    const branch = tree ? splitAsideBranch(value) : undefined;
    const label = plain(branch?.label ?? value);
    if (!branch) {
      previousDepth = -1;
      omittedAt = undefined;
      if (label) rows.push({ label });
      continue;
    }
    const { depth, prefix } = branch;
    if (omittedAt !== undefined && depth > omittedAt) continue;
    if (!label || depth > previousDepth + 1) {
      omittedAt = depth;
      continue;
    }
    omittedAt = undefined;
    previousDepth = depth;
    rows.push({ prefix, label });
  }
  return rows;
}

function renderRow(theme: Colors, width: number, row: DisplayRow): string {
  let prefix = row.prefix ?? "";
  const labelRoom = Math.min(10, Math.max(1, width - 3));
  const prefixRoom = Math.max(0, width - labelRoom);
  if (prefix.length > prefixRoom) {
    // Keep the final joint and closest ancestors, leaving readable name
    // space even for deep branches. Ellipsis denotes omitted columns.
    const tail = Math.max(0, Math.floor((prefixRoom - 2) / 3) * 3);
    prefix =
      tail >= 3
        ? "… " + prefix.slice(-tail)
        : prefixRoom >= 3
          ? prefix.slice(-3)
          : "";
  }
  return (
    (prefix ? theme.fg("dim", prefix) : "") +
    theme.fg("text", truncateToWidth(row.label, width - prefix.length, "…"))
  );
}

export interface AsideCardState {
  collapsed?: ReadonlySet<string>;
  hover?: { label: string; pulse: boolean };
}

export interface AsideFrame {
  lines: string[];
  headings: ReadonlyMap<number, string>;
}

export function renderAsideFrame(
  theme: Colors,
  width: number,
  height: number,
  sections: AsideRows,
  state: AsideCardState = {},
): AsideFrame {
  const headings = new Map<number, string>();
  if (width < 7 || height < 3) return { lines: [], headings };
  const blocks = sections.slice(0, MAX_SECTIONS).flatMap((section) => {
    const label = plain(section.label);
    const rows = displayRows(section.rows, label === "Secondary sessions");
    const collapsed = state.collapsed?.has(label) ?? false;
    return label && rows.length > 0
      ? [
          {
            label,
            rows,
            count: rows.length + Math.max(0, section.rows.length - MAX_ROWS),
            collapsed,
            shown: collapsed ? 0 : 1,
          },
        ]
      : [];
  });
  if (!blocks.length) return { lines: [], headings };
  const firstLines = blocks.reduce((sum, block) => sum + 1 + block.shown, 0);
  // Every card gets its heading. With nine cards and 24 terminal rows all
  // expanded cards can also show at least a real value.
  if (firstLines > height) return { lines: [], headings };
  // Match the session rail, without a frame or a background fill.
  const rail = theme.fg("accent", "▌");
  const lines: string[] = [];
  const textWidth = width - 3;
  let remaining = height - firstLines;
  const reserve = (label: string, rows: number) => {
    const block = blocks.find((item) => item.label === label);
    if (!block || block.collapsed) return;
    const lead = Math.max(
      0,
      Math.min(remaining, rows - block.shown, block.rows.length - block.shown),
    );
    block.shown += lead;
    remaining -= lead;
  };
  reserve("Knowledge", 3);
  // Keep the first real pyramidal branch alongside its group and summary.
  const secondaries = blocks.find(
    (block) => block.label === "Secondary sessions",
  );
  const firstBranch =
    secondaries?.rows
      .slice(0, 3)
      .findIndex((row) => row.prefix !== undefined) ?? -1;
  if (firstBranch >= 0) reserve("Secondary sessions", firstBranch + 1);
  while (remaining > 0) {
    let progress = false;
    for (const block of blocks) {
      if (!remaining) break;
      if (!block.collapsed && block.shown < block.rows.length) {
        block.shown++;
        remaining--;
        progress = true;
      }
    }
    if (!progress) break;
  }
  // Separate cards with a blank row when there is room. At tight heights
  // preserve the data instead of spending rows on decoration.
  for (const [
    position,
    { label, rows, count, shown, collapsed },
  ] of blocks.entries()) {
    const hover = state.hover?.label === label ? state.hover : undefined;
    const arrow = hover?.pulse
      ? collapsed
        ? "▶"
        : "▼"
      : collapsed
        ? "▸"
        : "▾";
    const overflow =
      !collapsed && count > shown ? " (+" + (count - shown) + ")" : "";
    const labelWidth = width - 6;
    const suffix = overflow.length < labelWidth ? overflow : "";
    const title =
      theme.bold(
        theme.fg(
          "text",
          truncateToWidth(label, labelWidth - suffix.length, "…"),
        ),
      ) + theme.fg("dim", suffix);
    headings.set(lines.length, label);
    lines.push(
      rail + " " + theme.fg(hover ? "accent" : "dim", arrow) + " " + title,
    );
    for (const row of rows.slice(0, shown)) {
      const text = renderRow(theme, textWidth, row);
      lines.push(
        rail +
          " " +
          text +
          " ".repeat(Math.max(0, textWidth - visibleWidth(text)) + 1),
      );
    }
    if (remaining > 0 && position < blocks.length - 1) {
      remaining--;
      lines.push("");
    }
  }
  while (lines.length < height) lines.push("");
  return { lines, headings };
}

export function renderAside(
  theme: Colors,
  width: number,
  height: number,
  sections: AsideRows,
  state?: AsideCardState,
): string[] {
  return renderAsideFrame(theme, width, height, sections, state).lines;
}
