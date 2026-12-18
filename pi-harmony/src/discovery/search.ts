import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { request } from "../transport/request.ts";
import { parseSearch, type SearchOperation, type SearchScope } from "./schema.ts";

export function renderDiscovery(result: object): string {
	return JSON.stringify(result).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		char => char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

export async function discover(operation: SearchOperation, id: string, params: SearchScope,
	signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<AgentToolResult<ReturnType<typeof parseSearch>>> {
	const result = parseSearch(operation, await request(operation, ctx.cwd, signal, { id, params }), params);
	return { content: [{ type: "text", text: renderDiscovery(result) }], details: result };
}
