import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

type Colors = Pick<Theme, "fg">;
const CONTEXT =
  /(?:^| )(\d+(?:\.\d+)?%|\?)\/(\d+(?:\.\d+)?[kM]?)( \(auto\))?(?= |$)/u;
const STATS =
  /^(?:(↑|↓|R|W)(\d+(?:\.\d+)?[kM]?)|CH(\d+(?:\.\d+)?%)|(\$\d+(?:\.\d+)?)( \(sub\))?)(?: |$)/u;

function colorModel(text: string, theme: Colors): string {
  const provider = /^\([^)]+\) /u.exec(text)?.[0] ?? "";
  return (
    theme.fg("dim", provider) +
    text
      .slice(provider.length)
      .split(/( • | → )/u)
      .map((part, index, all) => {
        if (index % 2 === 1) return theme.fg("dim", part);
        return theme.fg(all[index - 1] === " • " ? "accent" : "border", part);
      })
      .join("")
  );
}

/** Relabel Pi's own figures and preserve the host's warnings and model status. */
export function formatFooterStats(
  row: string,
  width: number,
  theme: Colors,
  onModel?: (model: string) => void,
): string[] {
  if (width < 1) return [];
  const native = () => [truncateToWidth(row, width)];
  const plain = stripVTControlCharacters(row);
  const context = CONTEXT.exec(plain);
  if (!context) return native();
  const start = context.index + (context[0].startsWith(" ") ? 1 : 0);
  const end = context.index + context[0].length;
  const contextNative = plain.slice(start, end);
  const warn = (["error", "warning"] as const).find((role) =>
    row.includes(theme.fg(role, contextNative)),
  );
  const metric = (
    label: string,
    value: string,
    role: "text" | "mdHeading" | "success" | "warning" | "error" = "text",
  ) => theme.fg("muted", label + " ") + theme.fg(role, value);
  const items: string[] = [];
  let cacheRead: string | undefined;
  let cacheWritten: string | undefined;
  let cacheHit: string | undefined;
  let cost: string | undefined;
  let subscribed = false;
  let left = plain.slice(0, start).trim();
  while (left) {
    const value = STATS.exec(left);
    if (!value) return native();
    if (value[1] === "↑" || value[1] === "↓")
      items.push(metric(value[1] === "↑" ? "Input" : "Output", value[2]!));
    else if (value[1] === "R") cacheRead = value[2];
    else if (value[1] === "W") cacheWritten = value[2];
    else if (value[3]) cacheHit = value[3];
    else if (value[4]) {
      cost = value[4];
      subscribed = value[5] !== undefined;
    }
    left = left.slice(value[0].length);
  }
  if (cacheRead) {
    items.push(
      metric("Cache", cacheRead) +
        (cacheHit ? theme.fg("dim", " (" + cacheHit + " hit)") : ""),
    );
  } else if (cacheHit) items.push(metric("Cache hit", cacheHit));
  if (cacheWritten) items.push(metric("Cache written", cacheWritten));
  if (cost)
    items.push(
      metric("Est.", cost, "mdHeading") +
        (subscribed ? theme.fg("dim", " (sub)") : ""),
    );
  const contextLabel =
    context[2] === "0"
      ? "unavailable"
      : context[1] === "?"
        ? "unknown / " + context[2]
        : context[1] + "/" + context[2];
  items.push(
    metric("Context", contextLabel, warn ?? "success") +
      (context[3] ? theme.fg("dim", " (auto)") : ""),
  );

  const tail = plain.slice(end);
  const split = / {2,}/u.exec(tail);
  const extra = (split ? tail.slice(0, split.index) : tail).trim();
  if (extra && extra !== "• xp") return native();
  if (extra) items.push(theme.fg("warning", "xp"));
  const right = split
    ? colorModel(tail.slice(split.index + split[0].length), theme)
    : "";
  const sep = theme.fg("dim", " · ");
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    const next = line ? line + sep + item : item;
    if (visibleWidth(next) <= width) {
      line = next;
    } else {
      if (line) lines.push(line);
      const segments = wrapTextWithAnsi(item, width);
      lines.push(...segments.slice(0, -1));
      line = segments.at(-1) ?? "";
    }
  }
  if (right && onModel) onModel(right);
  else if (right) {
    const model = truncateToWidth(right, width);
    const padding = width - visibleWidth(line) - visibleWidth(model);
    if (padding >= 2) line += " ".repeat(padding) + model;
    else {
      if (line) lines.push(line);
      line = " ".repeat(Math.max(0, width - visibleWidth(model))) + model;
    }
  }
  if (line) lines.push(line);
  return lines.map((text) => truncateToWidth(text, width));
}
