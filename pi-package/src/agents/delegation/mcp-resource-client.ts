import { request } from "node:http";
import { secondaryMcpResource, type McpResource } from "./mcp-contract.ts";

const VERSION = "2025-03-26";
const MAX_FRAME = 32 * 1024;
const MAX_TEXT = 4096;
const UTF8_TEXT = /^text\/plain(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/iu;
const JSON_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/iu;
const validRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function post(port: number, frame: object, signal: AbortSignal, notification = false): Promise<unknown> {
	const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...frame }));
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const req = request({
			hostname: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, signal, maxHeaderSize: 4096,
			headers: { "content-type": "application/json", "content-length": body.length, "mcp-protocol-version": VERSION,
				accept: "application/json, text/event-stream" },
		}, response => {
			response.on("error", reject);
			response.on("aborted", () => reject(new Error("MCP response aborted.")));
			let refused = false;
			const refuse = () => {
				refused = true;
				reject(new Error("Unsupported MCP response."));
				response.destroy();
			};
			if (response.headers["mcp-session-id"] !== undefined ||
				response.statusCode !== (notification ? 202 : 200) ||
				(!notification && !JSON_TYPE.test(response.headers["content-type"] ?? ""))) return refuse();
			let size = 0;
			const parts: Buffer[] = [];
			response.on("data", (chunk: Buffer) => {
				if (refused) return;
				size += chunk.length;
				if (size > (notification ? 0 : MAX_FRAME)) refuse();
				else parts.push(chunk);
			});
			response.on("end", () => {
				if (refused) return;
				try {
					resolve(notification ? undefined : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, size))));
				} catch { reject(new Error("Invalid MCP response.")); }
			});
		});
		req.on("error", reject);
		req.end(body);
	});
}

function result(value: unknown, id: number): Record<string, unknown> {
	if (!validRecord(value) || value.jsonrpc !== "2.0" || value.id !== id || "error" in value ||
		!validRecord(value.result)) throw new Error("Invalid MCP reply.");
	return value.result;
}

/** One bounded JSON-only, sessionless exchange with an operator-selected localhost server. */
export async function readSecondaryMcpResource({ server, port, uri }: McpResource, signal: AbortSignal,
	beforeDispatch: (active: AbortSignal) => Promise<void>): Promise<string> {
	if (!Number.isInteger(port) || port < 1024 || port > 65535 || !secondaryMcpResource(server, uri)) {
		throw new Error("Invalid secondary MCP resource route.");
	}
	const active = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
	const call = async (frame: object, notify = false) => {
		await beforeDispatch(active);
		active.throwIfAborted();
		return await post(port, frame, active, notify);
	};
	const init = result(await call({ id: 1, method: "initialize", params: { protocolVersion: VERSION,
		capabilities: {}, clientInfo: { name: "Harmony Secondary Resource Reader", version: "1" } } }), 1);
	if (init.protocolVersion !== VERSION || !validRecord(init.capabilities) || !validRecord(init.capabilities.resources) ||
		!validRecord(init.serverInfo) || typeof init.serverInfo.name !== "string" || !init.serverInfo.name.trim() ||
		typeof init.serverInfo.version !== "string" || !init.serverInfo.version.trim()) {
		throw new Error("MCP server does not support the scoped resource protocol.");
	}
	await call({ method: "notifications/initialized" }, true);
	const read = result(await call({ id: 2, method: "resources/read", params: { uri } }), 2);
	const contents = Array.isArray(read.contents) && read.contents.length === 1 ? read.contents[0] : undefined;
	if (!validRecord(contents) || contents.uri !== uri || "blob" in contents ||
		(contents.mimeType !== undefined && (typeof contents.mimeType !== "string" || !UTF8_TEXT.test(contents.mimeType))) ||
		typeof contents.text !== "string" || /[\uD800-\uDFFF]/u.test(contents.text) || Buffer.byteLength(contents.text) > MAX_TEXT) {
		throw new Error("MCP did not return the assigned bounded text.");
	}
	active.throwIfAborted();
	return contents.text;
}
