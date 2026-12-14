import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerListing } from "../src/discovery/listing.ts";
import { discover } from "../src/discovery/search.ts";

export default function (pi: ExtensionAPI): void {
	registerListing(pi);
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
