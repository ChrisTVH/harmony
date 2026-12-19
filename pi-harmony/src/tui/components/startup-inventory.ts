import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { StartupInventory } from "../host/startup-inventory.ts";

export function renderStartupInventory(
  theme: Pick<Theme, "fg">,
  inventory: StartupInventory,
  width: number,
  expanded: boolean,
): string[] {
  if (width < 12) return [];
  const lines: string[] = [];
  const addHeading = (heading: string) =>
    lines.push("", theme.fg("mdHeading", `[${heading}]`));
  const wrap = (text: string) =>
    lines.push(...wrapTextWithAnsi(text, width - 2).map((line) => "  " + line));
  if (inventory.guidance.length > 0) {
    addHeading("Global Guidance");
    if (expanded) {
      for (const { file, secondaryOnly } of inventory.guidance) {
        wrap(
          theme.fg("dim", file + (secondaryOnly ? " (secondary only)" : "")),
        );
      }
    } else {
      wrap(
        theme.fg("dim", inventory.guidance.map((item) => item.file).join(", ")),
      );
    }
  }
  if (inventory.agents.length > 0 || inventory.limited) {
    addHeading("Agents");
    for (const [role, title] of [
      ["primary", "Primary"],
      ["secondary", "Secondary"],
    ] as const) {
      const agents = inventory.agents.filter((item) => item.role === role);
      if (agents.length === 0) continue;
      const label = (id: string) =>
        id + (id === inventory.selected ? " (selected)" : "");
      if (!expanded) {
        wrap(
          theme.fg("muted", title + ": ") +
            theme.fg("dim", agents.map((agent) => label(agent.id)).join(", ")),
        );
      } else {
        wrap(theme.fg("muted", title));
        for (const agent of agents) {
          wrap(theme.fg("dim", `  ${label(agent.id)} · ${agent.description}`));
        }
      }
    }
    if (inventory.limited) wrap(theme.fg("dim", "Agent inventory limited."));
  }
  return lines;
}
