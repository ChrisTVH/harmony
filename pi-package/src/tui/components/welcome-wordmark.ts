import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const ink = {
	H: "accent", A: "border", R: "mdLink", M: "success", O: "toolDiffAdded",
	N: "mdHeading", Y: "thinkingXhigh",
} as const;

// These are the final terminal rows, not an image to resample.
// A letter marker changes the ink for the following cells without taking space.
// Keep leading spaces for alignment and edit the block characters directly.
// The 59 × 13 half-cell silhouette ends in the top half of the seventh row.
// Bottom, middle and top sextants give the three stripes the same stroke weight.
const resonance = [
	"H██    H██",
	"H██    H██  A▄███▄▄  R█▄▄█ M▄█▄███▄▄██▄  O▄▄██▄▄  N█▄▄██▄  Y██   Y██",
	"H████████   A▄▄▄██  R██   M██▀  M██  M██  O██  O▀█▄ N██▀ N▀██ Y▀█▄ Y██",
	"H██    H██ A▄██  A██  R██   M██   M██  M██  O██  O▄█▀ N██   N██  Y▀█▄█▀",
	"H▀█    H█▀  A▀██▀▀█  R█▀   M▀█▀  M█▀  M▀█  O▀▀██▀▀  N▀█   N█▀   Y██▀",
	"                        H🬭🬭🬭🬭🬭🬭🬭🬭🬭🬭🬭                 Y▄▄█▀",
	"                     A🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋🬋               Y▀▀",
	"                        M🬂🬂🬂🬂🬂🬂🬂🬂🬂🬂🬂",
] as const;

const monogram = [
	"H█A▄M█",
	"H█ M█",
] as const;

function prepare(rows: readonly string[], width: number) {
	return { width, rows: rows.map(row => row.split(/([HARMONY])/u)) };
}

const full = prepare(resonance, 59);
const compact = prepare(monogram, 3);
const select = (columns: number, rows: number) => columns >= full.width + 4 && rows >= 26 ? full : compact;

export function welcomeBannerHeight(columns: number, rows: number): number {
	return select(columns, rows).rows.length + 1;
}

export function welcomeBanner(theme: Pick<Theme, "fg">, columns: number, height: number): string[] {
	const art = select(columns, height);
	const left = " ".repeat(Math.max(0, Math.floor((columns - art.width) / 2)));
	return ["", ...art.rows.map(parts => {
		let painted = parts[0] ?? "";
		for (let i = 1; i + 1 < parts.length; i += 2) {
			const color = ink[parts[i] as keyof typeof ink];
			painted += theme.fg(color, parts[i + 1]!);
		}
		return left + truncateToWidth(painted, columns);
	})];
}
