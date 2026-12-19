import type { Theme } from "@earendil-works/pi-coding-agent";
import { cleanSessionTitle } from "../../sessions/title.ts";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const SESSION_GUTTER = 2;
export const hasSessionGutter = (columns: number): boolean => columns >= 36;

type Colors = Pick<Theme, "fg" | "bold">;
const plainLabel = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();

export function sessionTitle(
  theme: Colors,
  width: number,
  project: string,
  branch?: string | null,
  session?: string,
): string {
  const name = plainLabel(project) || "—";
  const branchName = plainLabel(branch ?? "");
  const title =
    theme.fg("dim", "Project: ") + theme.bold(theme.fg("text", name));
  const git = branchName
    ? theme.fg("dim", "  ·  Branch: ") + theme.fg("text", branchName)
    : "";
  const sessionName = cleanSessionTitle(session);
  const topic = sessionName
    ? theme.fg("dim", "  ·  Session: ") + theme.fg("text", sessionName)
    : "";
  return truncateToWidth(theme.fg("accent", "▌ ") + title + topic + git, width);
}

export function sessionFooterContext(
  theme: Pick<Theme, "fg">,
  width: number,
  agent: string,
  model?: string,
): string[] {
  const separator = theme.fg("dim", "  ·  ");
  const identity =
    theme.fg("dim", "Agent: ") +
    theme.fg("text", plainLabel(agent) || "Harmony") +
    (model ? separator + model : "");
  const hints = [
    theme.fg("dim", "/ commands"),
    theme.fg("dim", "@ reference"),
    theme.fg("dim", "$ attach"),
  ].join(separator);
  const line = identity + separator + hints;
  if (visibleWidth(line) <= width) return [line];
  return [truncateToWidth(identity, width), truncateToWidth(hints, width)];
}
