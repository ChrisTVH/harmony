import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isAgentId, MAX_AGENT_DEFINITION_BYTES, parseAgentDefinition, type AgentDefinition, type AgentDefinitionMode } from "./definition.ts";

export async function loadAgentDefinition(id: string, home = homedir(), mode: AgentDefinitionMode = "strict"): Promise<AgentDefinition> {
	if (!isAgentId(id)) throw new Error("Invalid agent ID.");
	const dir = join(home, ".pi", "harmony", "agents");
	if (await realpath(dir) !== dir) throw new Error("The agent definitions directory must not be a symlink.");
	const file = await open(join(dir, id + ".md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.nlink !== 1 || info.size > MAX_AGENT_DEFINITION_BYTES || (info.mode & 0o022) !== 0 ||
			info.uid !== process.getuid?.()) {
			throw new Error("The agent definition must be a bounded regular file owned by the operator.");
		}
		const bytes = Buffer.alloc(MAX_AGENT_DEFINITION_BYTES + 1);
		let total = 0;
		while (total < bytes.length) {
			const result = await file.read(bytes, total, bytes.length - total, total);
			if (!result.bytesRead) break;
			total += result.bytesRead;
		}
		if (total > MAX_AGENT_DEFINITION_BYTES) throw new Error("The agent definition is too large.");
		return parseAgentDefinition(id, new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total)), mode);
	} finally {
		await file.close();
	}
}
