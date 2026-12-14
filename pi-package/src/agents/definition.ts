import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const ID_PATTERN = /^[a-z0-9-]{1,48}(?![\s\S])/u;
export const AgentId = Type.String({ pattern: ID_PATTERN.source });
export const MAX_AGENT_DEFINITION_BYTES = 8192;
const MAX_DESCRIPTION_LENGTH = 160;

const Roles = Type.Union([Type.Literal("primary"), Type.Literal("secondary")]);
const Frontmatter = Type.Object({
	role: Roles,
	name: Type.String({ minLength: 1, maxLength: 64 }),
	description: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_DESCRIPTION_LENGTH })),
}, { additionalProperties: false });

type AgentRole = Static<typeof Roles>;
export type AgentDefinitionMode = "strict" | "secondary-compatibility";

interface AgentText {
	id: string;
	name: string;
	instructions: string;
}

type DescribedAgentDefinition = AgentText & { role: AgentRole; description: string };
type LegacySecondaryDefinition = AgentText & { role: "secondary"; description: null };
export type AgentDefinition = DescribedAgentDefinition | LegacySecondaryDefinition;
export type SecondaryDefinition = AgentDefinition & { role: "secondary" };

export function isAgentId(id: string): boolean {
	return ID_PATTERN.test(id);
}

export function parseAgentDefinition(id: string, text: string): DescribedAgentDefinition;
export function parseAgentDefinition(id: string, text: string, mode: AgentDefinitionMode): AgentDefinition;
export function parseAgentDefinition(id: string, text: string, mode: AgentDefinitionMode = "strict"): AgentDefinition {
	if (!isAgentId(id) || Buffer.byteLength(text) > MAX_AGENT_DEFINITION_BYTES || text.includes("\0")) {
		throw new Error("Invalid agent definition.");
	}
	// This fixed frontmatter is not general YAML.
	const normalized = text.replaceAll("\r\n", "\n");
	const match = /^---\nrole: ([^\r\n]+)\nname: ([^\r\n]+)\n(?:description: ([^\r\n]*)\n)?---\n([\s\S]+)$/u.exec(normalized);
	const header: unknown = { role: match?.[1], name: match?.[2]?.trim(), description: match?.[3]?.trim() };
	const instructions = match?.[4]?.trim();
	const unsafeLabel = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
	if (!Value.Check(Frontmatter, header) || header.name.length > 64 ||
		unsafeLabel.test(header.name) || !instructions) {
		throw new Error("Expected agent frontmatter (role, name, description) and Markdown instructions.");
	}
	const { role, name, description } = header;
	if (description === undefined) {
		if (mode === "secondary-compatibility" && role === "secondary") {
			return { id, role, name, description: null, instructions };
		}
		throw new Error("Agent definitions require a description.");
	}
	if (description.length > MAX_DESCRIPTION_LENGTH || unsafeLabel.test(description)) {
		throw new Error("Invalid agent description.");
	}
	return { id, role, name, description, instructions };
}

export function requireSecondary(definition: AgentDefinition): SecondaryDefinition {
	if (definition.role !== "secondary") {
		throw new Error("Only secondary agent definitions can be delegated to.");
	}
	return { ...definition, role: definition.role };
}
