import type { Theme } from "@earendil-works/pi-coding-agent";
import { centerWelcomeLine } from "./welcome.ts";

const title = "harmony";
// The same two-row, half-block construction as the compact Harmony H.
const blockTitle = [
  "█▄█ ▄▀▄ █▀▀█ █▄ ▄█ █▀█ █▄ █ █ █",
  "█ █ █▀█ █▀▀▄ █ ▀ █ █▄█ █ ▀█  █ ",
] as const;
const blockWidth = blockTitle[0].length;
const palette = [
  "accent",
  "border",
  "mdLink",
  "success",
  "toolDiffAdded",
  "thinkingXhigh",
  "mdHeading",
] as const;

function usesBlockTitle(columns: number, height: number): boolean {
  return columns >= blockWidth + 4 && height >= 23;
}

export function welcomeBannerHeight(columns: number, height: number): number {
  return usesBlockTitle(columns, height) ? 4 : columns >= title.length ? 3 : 2;
}

export function welcomeBanner(
  theme: Pick<Theme, "fg" | "bold">,
  columns: number,
  height: number,
): string[] {
  const large = usesBlockTitle(columns, height);
  const fitsName = columns >= title.length;
  const name = large ? blockTitle : [fitsName ? title : "h"];
  const rows = [
    "",
    ...name.map((row) => {
      const ink = theme.fg("text", row);
      return centerWelcomeLine(large ? ink : theme.bold(ink), columns);
    }),
  ];
  if (fitsName) {
    const width = large ? blockWidth : title.length;
    const edge = (index: number) =>
      Math.round((index * width) / palette.length);
    const strip = palette
      .map((role, index) =>
        theme.fg(role, "▔".repeat(edge(index + 1) - edge(index))),
      )
      .join("");
    rows.push(centerWelcomeLine(strip, columns));
  }
  return rows;
}
