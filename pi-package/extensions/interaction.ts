import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPrimaryProfile } from "../src/permissions/primary.ts";
import { permissionCommands } from "../src/permissions/operator.ts";
import { hasPolicyEnforcement } from "../src/permissions/schema.ts";
import { request } from "../src/transport/request.ts";
import { cancelInteraction } from "../src/interaction/lifecycle.ts";

import { registerHarmonyCommands, type CommandRoute } from "../src/commands/router.ts";

const guarded = new Set([
	"harmony_delegate", "harmony_ask_question", "harmony_skill", "harmony_read_external", "harmony_apply_patch", "harmony_exec_command",
	"harmony_write_stdin", "harmony_websearch", "harmony_webfetch", "harmony_view",
]);

const requiresSolitaryCall = (name: string) => guarded.has(name) ||
	((name === "harmony_read" || name === "harmony_ls") && process.env.HARMONY_PERMISSION_RULES !== undefined);

/** Pi prepares a batch before executing it. Guarded calls must be solitary,
 * so an unrelated sibling cannot cause an effect before or after a denial. */
export function registerInteraction(pi: ExtensionAPI): CommandRoute[] {
	const primary = registerPrimaryProfile(pi);
	let mixed = new Set<string>();
	let checkedBinary: string | undefined;
	pi.on("turn_start", () => { mixed = new Set(); });
	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		const tools = message.content.filter(part => part.type === "toolCall");
		mixed = new Set(tools.length > 1 && tools.some(tool => requiresSolitaryCall(tool.name)) ? tools.map(tool => tool.id) : []);
	});
	pi.on("tool_call", async (event, ctx) => {
		if (!primary.permits(event.toolName)) {
			return { block: true, reason: "This tool is outside the active Harmony primary profile." };
		}
		if (mixed.has(event.toolCallId) || (event.parentToolCallId && requiresSolitaryCall(event.toolName))) {
			return { block: true, reason: "Retry the Harmony interaction as a single top-level tool call." };
		}
		if (process.env.HARMONY_PERMISSION_RULES !== undefined && event.toolName.startsWith("harmony_")) {
			const binary = process.env.HARMONY_BIN || "harmony";
			if (checkedBinary !== binary) {
				try {
					const caps = await request("capabilities", ctx.cwd, ctx.signal);
					if (!hasPolicyEnforcement(caps)) {
						return { block: true, terminate: true, reason: "Harmony binary cannot enforce the configured policy. Set HARMONY_BIN to a matching build." };
					}
					checkedBinary = binary;
				} catch {
					return { block: true, terminate: true, reason: "Could not verify Harmony backend policy support; no tool was executed." };
				}
			}
		}
	});
	pi.on("session_shutdown", (_event, ctx) => { cancelInteraction(ctx); mixed.clear(); checkedBinary = undefined; });
	pi.on("model_select", (_event, ctx) => { cancelInteraction(ctx); });
	pi.on("session_tree", (_event, ctx) => { cancelInteraction(ctx); mixed.clear(); });
	return permissionCommands();
}

export default function (pi: ExtensionAPI): void {
	registerHarmonyCommands(pi, registerInteraction(pi));
}
