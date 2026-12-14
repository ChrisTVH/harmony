import { homedir } from "node:os";
import { readOperatorFile, withOperatorDirectory } from "./operator-files.ts";
import { isAgentId, MAX_AGENT_DEFINITION_BYTES, parseAgentDefinition, type AgentDefinition, type AgentDefinitionMode } from "./definition.ts";

export async function loadAgentDefinition(id: string, home = homedir(), mode: AgentDefinitionMode = "strict"): Promise<AgentDefinition> {
	if (!isAgentId(id)) throw new Error("Invalid agent ID.");
	const definition = await withOperatorDirectory(home, [".pi", "harmony", "agents"], false, async dir => {
		const text = await readOperatorFile(dir, id + ".md", MAX_AGENT_DEFINITION_BYTES, false);
		if (text === undefined) throw new Error("Missing agent definition.");
		return parseAgentDefinition(id, text, mode);
	});
	if (!definition) throw new Error("Missing agent definitions directory.");
	return definition;
}
