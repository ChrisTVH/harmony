import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSecondaryErrorRedaction, registerSecondaryHistory } from "../../src/agents/delegation/delivery.ts";
import { createSecondaryRuntime } from "../../src/agents/delegation/runtime.ts";

export default function (pi: ExtensionAPI, scratchRoot?: string): void {
	const secondary = createSecondaryRuntime(pi, scratchRoot);
	if (!secondary) return;
	pi.on("session_start", (_event, ctx) => secondary.retire(ctx));
	registerSecondaryErrorRedaction(pi);
	pi.on("model_select", (_event, ctx) => secondary.retire(ctx));
	pi.on("session_tree", (_event, ctx) => secondary.retire(ctx));
	pi.on("session_shutdown", (_event, ctx) => secondary.retire(ctx));
	registerSecondaryHistory(pi, secondary.delivery, secondary.current, secondary.outbound);
	pi.registerTool(secondary.tool);
}
