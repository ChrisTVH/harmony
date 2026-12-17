import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const WELCOME_COLUMNS = 75;
const MIN_COLUMNS = 36;
const MIN_ROWS = 20;

type Colors = Pick<Theme, "fg">;
export interface WelcomeContext { agent: string; model: string; path: string; shortcuts?: string }

const label = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");

export function welcomeGeometry(columns: number, rows: number) {
	if (columns < MIN_COLUMNS || rows < MIN_ROWS) return;
	const width = Math.min(columns - 4, WELCOME_COLUMNS);
	return { width, left: Math.floor((columns - width) / 2) };
}

/** Share the editor's left edge without centering each row or section. */
export function insetWelcomeRows(rows: readonly string[], left: number): string[] {
	const margin = " ".repeat(left);
	return rows.map(row => row ? margin + row : row);
}

export function centerWelcomeLine(line: string, columns: number): string {
	const text = visibleWidth(line) > columns ? truncateToWidth(line, columns) : line;
	return " ".repeat(Math.max(0, Math.floor((columns - visibleWidth(text)) / 2))) + text;
}

export function welcomeDetails(theme: Colors, data: WelcomeContext, width: number, columns: number): string[] {
	const identity = theme.fg("accent", label(data.agent)) + theme.fg("muted", " · ") + theme.fg("text", label(data.model));
	const location = theme.fg("dim", "Project: ") + theme.fg("muted", label(data.path));
	const hints = data.shortcuts ? theme.fg("dim", label(data.shortcuts)) : "";
	const line = hints ? location + theme.fg("dim", "  ·  ") + hints : location;
	const rows = hints && visibleWidth(line) > width ? [identity, location, hints] : [identity, line];
	return rows.map(row => centerWelcomeLine(truncateToWidth(row, width), columns));
}
