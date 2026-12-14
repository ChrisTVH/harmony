import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { CodemodeSandbox, type CodemodeTool } from "@earendil-works/pi-codemode";
import { discover, DISCOVERY_GLOBALS } from "@earendil-works/pi-codemode/discovery";
import type { ScriptSource } from "./source.ts";

type Tool = ExtensionToolContext["tools"][number];
type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
let workers = 0;

function reserve(): () => void {
	if (workers >= 2) throw new Error("All Harmony Code Mode workers are busy.");
	workers++;
	return () => { workers--; };
}

interface Run {
	source: ScriptSource;
	tools: readonly Tool[];
	signal: AbortSignal;
	call(name: string, args: unknown, signal: AbortSignal): Promise<Outcome>;
}

export async function executeScript(run: Run): Promise<AgentToolResult<unknown>> {
	const tools: CodemodeTool[] = run.tools.map(tool => ({
		name: tool.name, description: tool.description, inputSchema: { ...tool.parameters },
		async execute(args, { signal }) {
			const outcome = await run.call(tool.name, args, signal);
			const result = outcome.result;
			if (outcome.isError) throw new Error("Harmony denied or could not complete this operation.");
			return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
		},
	}));
	const catalog = { tools, namespaces: [] };
	const sandbox = new CodemodeSandbox({
		tools, globals: DISCOVERY_GLOBALS.map(name => ({
			name, spread: true,
			execute(args: unknown) { return discover(catalog, name, Array.isArray(args) ? args : []); },
		})),
		timeoutMs: run.source.timeoutMs, memoryLimitBytes: 256 * 1024 * 1024, acquireWorker: reserve,
	});
	try {
		const result = await sandbox.execute(run.source.code, { signal: run.signal });
		const parts = result.output.flatMap(part => part.type === "text" ? [part.text] : []);
		if (result.ok && result.value !== undefined) {
			parts.push(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
		}
		const full = Buffer.from(parts.join("\n"));
		const bounded = new TextDecoder().decode(full.subarray(0, run.source.outputBytes));
		const status = result.ok ? "Script completed" : "Script failed (" + result.error.kind + ")";
		const text = [status, bounded, ...(full.length > run.source.outputBytes ? ["[Output truncated in memory.]"] : [])].join("\n");
		return { content: [{ type: "text", text }], details: {}, ...(result.ok ? {} : { isError: true }) };
	} finally { await sandbox.close(); }
}
