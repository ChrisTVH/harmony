import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { readOperatorFile, withOperatorDirectory } from "../operator-files.ts";
import {
  isAgentId,
  MAX_AGENT_DEFINITION_BYTES,
  parseAgentDefinition,
  type AgentDefinition,
} from "./definition.ts";

export async function loadAgentDefinition(
  id: string,
  home = homedir(),
): Promise<AgentDefinition> {
  if (!isAgentId(id)) throw new Error("Invalid agent ID.");
  const definition = await withOperatorDirectory(
    home,
    [".pi", "harmony", "agents"],
    false,
    async (dir) => {
      const text = await readOperatorFile(
        dir,
        id + ".md",
        MAX_AGENT_DEFINITION_BYTES,
        false,
      );
      if (text === undefined) throw new Error("Missing agent definition.");
      return parseAgentDefinition(id, text);
    },
  );
  if (!definition) throw new Error("Missing agent definitions directory.");
  return definition;
}

export async function loadPrimaryDefinition(
  id: string,
  home = homedir(),
): Promise<AgentDefinition> {
  if (id !== "harmony") return loadAgentDefinition(id, home);
  const local = await withOperatorDirectory(
    home,
    [".pi", "harmony", "agents"],
    true,
    async (dir) =>
      readOperatorFile(dir, "harmony.md", MAX_AGENT_DEFINITION_BYTES, true),
  );
  const source =
    local ??
    (await readFile(
      new URL("../../../assets/agents/harmony.md", import.meta.url),
      "utf8",
    ));
  return parseAgentDefinition(id, source);
}
