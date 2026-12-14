import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { request } from "../src/transport/request.ts";

async function discover(operation: string, id: string, params: unknown, signal: AbortSignal | undefined, ctx: ExtensionContext) {
	const result = await request(operation, ctx.cwd, signal, { id, params });
	const text = JSON.stringify(result).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
	return { content: [{ type: "text" as const, text }], details: result };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "harmony_ls",
		label: "List workspace directory",
		description: "List one workspace directory by name, including hidden entries except .git. Does not follow links. Pass next_after as after for the next page.",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ maxLength: 4096, description: "Path relative to the workspace; defaults to ." })),
			after: Type.Optional(Type.String({ maxLength: 255, description: "Continue after this name, from next_after." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		}, { additionalProperties: false }),
		execute: (id, params, signal, _update, ctx) => discover("fs.list", id, params, signal, ctx),
	});
	pi.registerTool({
		name: "harmony_find",
		label: "Find workspace files",
		description: "Find regular files by glob. Patterns with / are relative to the search directory; patterns without / match basenames. Results are workspace-relative and respect .gitignore. No shell or link following.",
		parameters: Type.Object({
			pattern: Type.String({ minLength: 1, maxLength: 1024 }),
			path: Type.Optional(Type.String({ maxLength: 4096 })),
			hidden: Type.Optional(Type.Boolean({ description: "Include hidden paths, except .git (default false)." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		}, { additionalProperties: false }),
		execute: (id, params, signal, _update, ctx) => discover("fs.find", id, params, signal, ctx),
	});
	pi.registerTool({
		name: "harmony_grep",
		label: "Search workspace text",
		description: "Search UTF-8 text in a workspace file or directory by regex or literal. Returns workspace-relative path, 1-based line, and optional context. Directory searches respect .gitignore; narrow the path or include glob if truncated.",
		parameters: Type.Object({
			pattern: Type.String({ minLength: 1, maxLength: 1024 }),
			path: Type.Optional(Type.String({ maxLength: 4096 })),
			include: Type.Optional(Type.String({ maxLength: 1024 })),
			literal: Type.Optional(Type.Boolean()),
			ignore_case: Type.Optional(Type.Boolean()),
			hidden: Type.Optional(Type.Boolean()),
			context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		}, { additionalProperties: false }),
		execute: (id, params, signal, _update, ctx) => discover("fs.grep", id, params, signal, ctx),
	});
}
