import { loadGuidance } from "../../agents/guidance.ts";
import {
  installedAgents,
  type InstalledAgent,
} from "../../agents/definitions/inventory.ts";

export interface StartupInventory {
  guidance: readonly { file: string; secondaryOnly: boolean }[];
  agents: readonly InstalledAgent[];
  limited: boolean;
  selected?: string;
}

export async function startupInventory(
  selected: string | undefined,
): Promise<StartupInventory> {
  const [primary, secondary, agents] = await Promise.all([
    loadGuidance("primary").catch(() => undefined),
    loadGuidance("secondary").catch(() => undefined),
    installedAgents(),
  ]);
  const primaryFiles = primary?.layers.map((layer) => layer.file) ?? [];
  const secondaryFiles = secondary?.layers.map((layer) => layer.file) ?? [];
  const guidance = Array.from(
    new Set([...primaryFiles, ...secondaryFiles]),
    (file) => ({
      file,
      secondaryOnly: file === "secondary-behavior.md",
    }),
  );
  return {
    guidance,
    agents: agents.entries,
    limited: agents.limited,
    selected,
  };
}
