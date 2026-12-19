import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import type { AgentDefinition } from "./definition.ts";
import {
  isAgentId,
  MAX_AGENT_DEFINITION_BYTES,
  parseAgentDefinition,
} from "./definition.ts";
import { readOperatorFile, withOperatorDirectory } from "../operator-files.ts";
import { loadPrimaryDefinition } from "./store.ts";

export type InstalledAgent = Pick<
  AgentDefinition,
  "id" | "role" | "name" | "description"
>;

const MAX_DIRECTORY_ENTRIES = 256;

function summary({
  id,
  role,
  name,
  description,
}: AgentDefinition): InstalledAgent {
  return { id, role, name, description };
}

/** Operator-facing inventory only. These entries do not grant delegation authority. */
export async function installedAgents(
  home = homedir(),
): Promise<{ entries: InstalledAgent[]; limited: boolean }> {
  const entries: InstalledAgent[] = [];
  let limited = false;
  try {
    const bundled = await loadPrimaryDefinition("harmony", home);
    if (bundled.role === "primary") entries.push(summary(bundled));
  } catch {
    /* An invalid operator override is not advertised. */
  }

  await withOperatorDirectory(
    home,
    [".pi", "harmony", "agents"],
    true,
    async (dir) => {
      const children = await opendir(`/proc/self/fd/${dir.fd}`);
      let scanned = 0;
      for await (const child of children) {
        if (++scanned > MAX_DIRECTORY_ENTRIES) {
          limited = true;
          break;
        }
        if (!child.isFile() || !child.name.endsWith(".md")) continue;
        const id = child.name.slice(0, -3);
        if (id === "harmony" || !isAgentId(id)) continue;
        try {
          const text = await readOperatorFile(
            dir,
            child.name,
            MAX_AGENT_DEFINITION_BYTES,
            false,
          );
          if (text !== undefined)
            entries.push(summary(parseAgentDefinition(id, text)));
        } catch {
          /* Ignore untrusted, invalid, or concurrently removed definitions. */
        }
      }
    },
  ).catch(() => {
    /* An unavailable or unsafe directory is not traversed. */
  });
  entries.sort((a, b) =>
    a.role === b.role
      ? a.id.localeCompare(b.id)
      : a.role === "primary"
        ? -1
        : 1,
  );
  return { entries, limited };
}
