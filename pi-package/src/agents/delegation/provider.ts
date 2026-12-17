import { Type } from "typebox";
import { Value } from "typebox/value";
import { isScratchInput, ScratchParameters, type ScratchInput } from "../../scratch/operations.ts";
import type { Endpoint } from "./config.ts";
import { PATCH_SYNTAX_DESCRIPTION, PATCH_SYNTAX_TOOL, PatchSyntaxParameters } from "../../patch/syntax-contract.ts";
import { LIST_TOOL, ListParameters, type ListRequest } from "../../discovery/schema.ts";
import { FindParameters, GrepParameters, type FindRequest, type GrepRequest } from "./search.ts";
import { exactSecondaryPath } from "./artifact.ts";
import { ReadKnowledge, WriteKnowledge, WriteKnowledgeParameters, type KnowledgeCall } from "./knowledge-contract.ts";
import type { SecondaryControls } from "./generation.ts";

const MAX_RESPONSE = 32 * 1024;
const MAX_REQUEST = 80 * 1024;
const MAX_TOOL_ARGUMENT_BYTES = 2048;
export const MAX_SECONDARY_PATCH_BYTES = 4096;
export const MAX_SECONDARY_PATCH_ARGUMENT_BYTES = 8192;
const SecondaryPatchSyntaxParameters = Type.Object({
	patchText: Type.String({ maxLength: MAX_SECONDARY_PATCH_BYTES }),
}, { additionalProperties: false });
const Tool = Type.Object({ id: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,96}$" }),
	type: Type.Literal("function"), function: Type.Object({
		name: Type.Union([Type.Literal(LIST_TOOL), Type.Literal("harmony_find"), Type.Literal("harmony_grep"), Type.Literal(PATCH_SYNTAX_TOOL), Type.Literal("harmony_read"), Type.Literal("read_snapshot"), Type.Literal("ask_operator"), Type.Literal("check_snapshot_json"),
			Type.Literal("read_project_knowledge"), Type.Literal("write_project_knowledge"), Type.Literal("scratch_files")]),
		arguments: Type.String({ maxLength: MAX_RESPONSE }),
	}) });
const Response = Type.Object({ model: Type.Optional(Type.String()), choices: Type.Tuple([Type.Object({
	finish_reason: Type.Union([Type.Literal("tool_calls"), Type.Literal("stop")]),
	message: Type.Object({
		role: Type.Literal("assistant"), content: Type.Union([Type.String({ maxLength: 8192 }), Type.Null()]),
		tool_calls: Type.Optional(Type.Tuple([Tool])),
	}),
})]) });
const SnapshotArgs = Type.Object({ index: Type.Integer({ minimum: 1, maximum: 4 }) }, { additionalProperties: false });
const ReadArgs = Type.Object({ path: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false });
const QuestionArgs = Type.Object({ question: Type.String({ minLength: 1, maxLength: 400 }) }, { additionalProperties: false });
const Tools = [
	{ type: "function", function: { name: "harmony_find", description: "Find paths recursively by glob inside one exact approved directory. Up to 16 visible files, no file contents. Hidden files and unapproved subtrees are excluded.", parameters: FindParameters } },
	{ type: "function", function: { name: "harmony_grep", description: "Search approved text recursively by literal or regex in one exact approved directory. Up to eight matching lines, with no surrounding context. Hidden files and unapproved subtrees are excluded.", parameters: GrepParameters } },
	{ type: "function", function: { name: LIST_TOOL, description: "List one exact operator-approved project directory without recursion. Default and maximum 16 entries per page; pass next_after as after. No file contents.", parameters: ListParameters } },
	{ type: "function", function: { name: PATCH_SYNTAX_TOOL, description: PATCH_SYNTAX_DESCRIPTION + ` Secondary limits: ${MAX_SECONDARY_PATCH_BYTES} UTF-8 bytes of patch text and ${MAX_SECONDARY_PATCH_ARGUMENT_BYTES} bytes of JSON arguments.`, parameters: SecondaryPatchSyntaxParameters } },
	{ type: "function", function: { name: "harmony_read", description: "Read a permitted relative project text file (up to 4096 bytes). Live content requires operator review.", parameters: ReadArgs } },
	{ type: "function", function: { name: "scratch_files", description: "Use private temporary text files for this assignment only. list needs no path; read, write and remove need an exact /tmp/harmony/ path; only write takes text. The whole tool argument object is limited to 2 KiB. No secrets, project files, shell or network. Nothing is automatically shared or saved when the assignment ends.", parameters: ScratchParameters } },
	{ type: "function", function: { name: "read_project_knowledge", description: "Open an assigned record before working. For long bodies continue with next_offset. Read the entire latest record before updating; choose version=approved only for a plan baseline.", parameters: ReadKnowledge } },
	{ type: "function", function: { name: "write_project_knowledge", description: "Create with draft and no expected revision. Edit an owned record at its current revision. Prefer changes to preserve the rest: set title or task state, replace one uniquely matching substring with {before,after}, or append text. A full draft replacement requires reading the whole short record. Plans remain drafts.", parameters: WriteKnowledgeParameters } },
	{ type: "function", function: { name: "check_snapshot_json", description: "Validate one approved numbered JSON snapshot (at most 4,096 UTF-8 bytes and 32 levels of nesting). Returns a typed syntax result, not file content.", parameters: SnapshotArgs } },
	{ type: "function", function: { name: "read_snapshot", description: "Read a sealed input snapshot by its index, not a live file.", parameters: SnapshotArgs } },
	{ type: "function", function: { name: "ask_operator", description: "Pause for one operator answer. This cannot authorize any other effect.", parameters: QuestionArgs } },
];

export interface ToolCall {
	id: string;
	type: "function";
	function: { name: typeof LIST_TOOL | "harmony_find" | "harmony_grep" | typeof PATCH_SYNTAX_TOOL | "harmony_read" | "read_snapshot" | "ask_operator" | "check_snapshot_json" | "read_project_knowledge" | "write_project_knowledge" | "scratch_files"; arguments: string };
}
export type Message =
	| { role: "system" | "user" | "assistant"; content: string }
	| { role: "assistant"; content: null; tool_calls: [ToolCall] }
	| { role: "tool"; tool_call_id: string; content: string };
export type Reply =
	| { kind: "answer"; text: string }
	| { kind: "read" | "json-check"; call: ToolCall; index: number }
	| { kind: "question"; call: ToolCall; question: string }
	| { kind: "live-read"; call: ToolCall; path: string }
	| { kind: "list"; call: ToolCall; args: ListRequest }
	| { kind: "find"; call: ToolCall; args: FindRequest }
	| { kind: "grep"; call: ToolCall; args: GrepRequest }
	| { kind: "patch-syntax"; call: ToolCall; patchText: string }
	| { kind: "patch-syntax-limit"; call: ToolCall }
	| (KnowledgeCall & { call: ToolCall })
	| { kind: "scratch"; call: ToolCall; args: ScratchInput };

export function parseReply(value: unknown, expectedModel?: string): Reply {
	if (!Value.Check(Response, value)) throw new Error("Invalid secondary model response.");
	if (expectedModel !== undefined && value.model !== expectedModel) {
		throw new Error("The secondary endpoint did not confirm the requested model.");
	}
	const response = value.choices[0];
	const call = response.message.tool_calls?.[0];
	if (response.finish_reason === "stop" && !call && response.message.content?.trim()) {
		const text = response.message.content;
		if (!text.includes("\0") && Buffer.byteLength(text) <= 8192) return { kind: "answer", text };
	}
	if (response.finish_reason !== "tool_calls" || !call) throw new Error("Invalid secondary completion.");
	const bytes = Buffer.byteLength(call.function.arguments);
	const oversizedPatch = (): Reply => ({
		kind: "patch-syntax-limit", call: { ...call, function: { ...call.function, arguments: "{}" } },
	});
	if (call.function.name === PATCH_SYNTAX_TOOL) {
		if (bytes > MAX_SECONDARY_PATCH_ARGUMENT_BYTES) return oversizedPatch();
		const args: unknown = JSON.parse(call.function.arguments);
		if (!Value.Check(PatchSyntaxParameters, args)) throw new Error("Invalid secondary tool arguments.");
		if (Buffer.byteLength(args.patchText) > MAX_SECONDARY_PATCH_BYTES) return oversizedPatch();
		return { kind: "patch-syntax", call, patchText: args.patchText };
	}
	if (bytes > MAX_TOOL_ARGUMENT_BYTES) throw new Error("Secondary tool arguments exceed their byte limit.");
	const args: unknown = JSON.parse(call.function.arguments);
	switch (call.function.name) {
		case "scratch_files":
			if (isScratchInput(args)) return { kind: "scratch", call, args };
			break;
		case "read_project_knowledge":
			if (Value.Check(ReadKnowledge, args)) return { kind: "knowledge-read", call, args };
			break;
		case "write_project_knowledge":
			if (Value.Check(WriteKnowledge, args)) return { kind: "knowledge-write", call, args };
			break;
		case "harmony_find":
			if (Value.Check(FindParameters, args)) return { kind: "find", call, args };
			break;
		case "harmony_grep":
			if (Value.Check(GrepParameters, args)) return { kind: "grep", call, args };
			break;
		case LIST_TOOL:
			if (Value.Check(ListParameters, args)) return { kind: "list", call, args };
			break;
		case "harmony_read":
			if (Value.Check(ReadArgs, args) && exactSecondaryPath(args.path)) return { kind: "live-read", call, path: args.path };
			break;
		case "read_snapshot":
			if (Value.Check(SnapshotArgs, args)) return { kind: "read", call, index: args.index };
			break;
		case "check_snapshot_json":
			if (Value.Check(SnapshotArgs, args)) return { kind: "json-check", call, index: args.index };
			break;
		case "ask_operator":
			if (Value.Check(QuestionArgs, args) && args.question.trim() &&
				!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args.question)) return { kind: "question", call, question: args.question };
	}
	throw new Error("Invalid secondary tool arguments.");
}

async function boundedJson(response: globalThis.Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("No secondary response body.");
	const chunks: Uint8Array[] = [];
	let size = 0;
	let complete = false;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) { complete = true; break; }
			size += chunk.value.byteLength;
			if (size > MAX_RESPONSE) throw new Error("Secondary response exceeds its byte limit.");
			chunks.push(chunk.value);
		}
	} finally {
		if (!complete) void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
	return JSON.parse(text);
}

export interface AvailableTools { read: boolean; question: boolean; jsonCheck?: true; knowledgeRead?: true; knowledgeWrite?: true; scratch?: true; liveRead?: true; patchSyntax?: true; list?: true; search?: true }

export function askSecondary(endpoint: Endpoint, messages: Message[], signal: AbortSignal,
	available: AvailableTools, controls?: SecondaryControls): Promise<Reply> {
	return requestSecondary(endpoint, messages, signal, available, controls, controls?.explicitModel !== undefined || controls?.thinking !== undefined);
}

export function askVerifiedSecondary(endpoint: Endpoint, messages: Message[], signal: AbortSignal,
	available: AvailableTools, controls?: SecondaryControls, admit?: (bytes: number) => void): Promise<Reply> {
	return requestSecondary(endpoint, messages, signal, available, controls, true, admit);
}

async function requestSecondary(endpoint: Endpoint, messages: Message[], signal: AbortSignal,
	available: AvailableTools, controls: SecondaryControls | undefined, verifyModel: boolean, admit?: (bytes: number) => void): Promise<Reply> {
	const tools = Tools.filter(({ function: { name } }) => {
		switch (name) {
			case "scratch_files": return available.scratch === true;
			case "read_snapshot": return available.read;
			case LIST_TOOL: return available.list === true;
			case "harmony_find":
			case "harmony_grep": return available.search === true;
			case PATCH_SYNTAX_TOOL: return available.patchSyntax === true;
			case "harmony_read": return available.liveRead === true;
			case "read_project_knowledge": return available.knowledgeRead === true;
			case "write_project_knowledge": return available.knowledgeWrite === true;
			case "ask_operator": return available.question;
			case "check_snapshot_json": return available.jsonCheck === true;
			default: return false;
		}
	});
	const body = JSON.stringify({
		model: endpoint.model, messages, ...(tools.length ? { tools, parallel_tool_calls: false } : {}), stream: false,
		[controls?.tokenField ?? "max_tokens"]: 2048,
		...(controls?.temperature !== undefined ? { temperature: controls.temperature } : {}),
		...(controls?.topP !== undefined ? { top_p: controls.topP } : {}),
		...(controls?.reasoningEffort !== undefined ? { reasoning_effort: controls.reasoningEffort } : {}),
	});
	return parseReply(await requestBoundedCompletion(endpoint, body, signal, admit), verifyModel ? endpoint.model : undefined);
}

export async function requestBoundedCompletion(endpoint: Endpoint, body: string, signal: AbortSignal, admit?: (bytes: number) => void): Promise<unknown> {
	const bytes = Buffer.byteLength(body);
	if (bytes > MAX_REQUEST) throw new Error("Secondary context exceeds its byte limit.");
	signal.throwIfAborted();
	admit?.(bytes);
	const response = await fetch(endpoint.url, {
		method: "POST", redirect: "error", signal,
		headers: {
			"Content-Type": "application/json",
			...(endpoint.bearer ? { Authorization: "Bearer " + endpoint.bearer } : {}),
		},
		body,
	});
	if (!response.ok) {
		void response.body?.cancel().catch(() => {});
		throw new Error("The secondary endpoint rejected the request.");
	}
	return boundedJson(response);
}
