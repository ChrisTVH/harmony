import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { exactSecondaryPath } from "./artifact.ts";

const AGENT_ID = /^[a-z0-9-]{1,48}$/u;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u;
const DEFINITION_BYTES = 8192;

export const SecondaryId = Type.String({ pattern: AGENT_ID.source });
const PathList = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 32, uniqueItems: true });
const Profile = Type.Object({
	id: SecondaryId,
	files: PathList,
	question: Type.Boolean(),
	proposal_targets: Type.Optional(PathList),
	review: Type.Optional(Type.Boolean()),
	json_check: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const ProfileList = Type.Array(Profile, { minItems: 1, maxItems: 16 });
type Profile = Static<typeof Profile>;
export type Selection =
	| { kind: "legacy"; id: string }
	| { kind: "selectable"; profiles: readonly Profile[] };

export function secondarySelection(raw: string | undefined, legacy: string | undefined): Selection | undefined {
	if (raw === undefined) return legacy && AGENT_ID.test(legacy) ? { kind: "legacy", id: legacy } : undefined;
	if (legacy !== undefined || Buffer.byteLength(raw) > 16 * 1024) return;
	try {
		const value: unknown = JSON.parse(raw);
		if (!Value.Check(ProfileList, value) || new Set(value.map(profile => profile.id)).size !== value.length ||
			value.some(profile => [...profile.files, ...(profile.proposal_targets ?? [])]
				.some(path => !exactSecondaryPath(path)))) return;
		return { kind: "selectable", profiles: value };
	} catch { return; }
}

export function selectSecondary(selection: Selection, id: string | undefined, requested: readonly string[], capability?: { kind: "propose"; targets: readonly string[] } | { kind: "review" },
	jsonCheck = false): {
	id: string; question: boolean;
} {
	if (!capability && !jsonCheck && selection.kind === "legacy" && (id === undefined || id === selection.id)) {
		return { id: selection.id, question: true };
	}
	if (selection.kind === "selectable") {
		const profile = selection.profiles.find(candidate => candidate.id === id);
		if (profile && requested.every(path => profile.files.includes(path)) && (!jsonCheck || profile.json_check === true) &&
			(!capability || (capability.kind === "review" ? profile.review === true :
				capability.targets.length > 0 && capability.targets.every(path => profile.proposal_targets?.includes(path) === true)))) {
			return { id: profile.id, question: profile.question };
		}
	}
	throw new Error("The secondary profile or requested files are not allowed.");
}

export interface Endpoint {
	url: string;
	model: string;
	label: string;
	bearer?: string;
}

export interface Definition {
	id: string;
	name: string;
	instructions: string;
}

export function secondaryEndpoint(env: NodeJS.ProcessEnv = process.env): Endpoint {
	const endpoint = env.HARMONY_SECONDARY_ENDPOINT;
	const model = env.HARMONY_SECONDARY_MODEL;
	const bearer = env.HARMONY_SECONDARY_TOKEN;
	if (!endpoint || endpoint.length > 1024 || !model || !MODEL_ID.test(model) ||
		(bearer !== undefined && !/^[!-~]{1,4096}$/u.test(bearer))) {
		throw new Error("Configure a dedicated secondary endpoint and model in the launcher.");
	}
	const url = new URL(endpoint);
	if ((url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
		url.username || url.password || url.search || url.hash || !url.pathname.endsWith("/chat/completions")) {
		throw new Error("Use an HTTPS chat completions endpoint or an explicit IPv4 loopback endpoint.");
	}
	return { url: url.href, model, label: url.origin + url.pathname, ...(bearer ? { bearer } : {}) };
}

export function sameSecondaryEndpoint(left: Endpoint, right: Endpoint): boolean {
	return left.url === right.url && left.model === right.model && left.bearer === right.bearer;
}

export function parseDefinition(id: string, text: string): Definition {
	if (!AGENT_ID.test(id) || Buffer.byteLength(text) > DEFINITION_BYTES || text.includes("\0")) {
		throw new Error("Invalid secondary definition.");
	}
	const normalized = text.replaceAll("\r\n", "\n");
	const matched = /^---\nrole: secondary\nname: ([^\n]+)\n---\n([\s\S]+)$/u.exec(normalized);
	const name = matched?.[1]?.trim();
	const instructions = matched?.[2]?.trim();
	if (!name || name.length > 64 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) || !instructions) {
		throw new Error("Expected secondary frontmatter (role, name) and Markdown instructions.");
	}
	return { id, name, instructions };
}

export async function loadDefinition(id: string): Promise<Definition> {
	if (!AGENT_ID.test(id)) throw new Error("Invalid secondary agent ID.");
	const dir = join(homedir(), ".pi", "harmony", "agents");
	if (await realpath(dir) !== dir) throw new Error("The secondary definitions directory must not be a symlink.");
	const file = await open(join(dir, id + ".md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.nlink !== 1 || info.size > DEFINITION_BYTES || (info.mode & 0o022) !== 0 ||
			info.uid !== process.getuid?.()) {
			throw new Error("The secondary definition must be a bounded regular file owned by the operator.");
		}
		const bytes = Buffer.alloc(DEFINITION_BYTES + 1);
		let total = 0;
		while (total < bytes.length) {
			const result = await file.read(bytes, total, bytes.length - total, total);
			if (!result.bytesRead) break;
			total += result.bytesRead;
		}
		if (total > DEFINITION_BYTES) throw new Error("The secondary definition is too large.");
		return parseDefinition(id, new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total)));
	} finally {
		await file.close();
	}
}
