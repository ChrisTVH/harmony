import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { restrictedDelivery, type Transcript } from "../interaction/delivery.ts";
import { ORCHESTRATION_TOOL as NAME, StatusReceipt } from "./contract.ts";

const isSource = (message: Transcript): boolean => message.role === "toolResult" && message.toolName === NAME;
const restricted = (message: Transcript): boolean => isSource(message) && !Value.Check(StatusReceipt, message.details);

export function primaryChildDelivery(pi: ExtensionAPI, current: (ctx: ExtensionContext) => boolean): ReturnType<typeof restrictedDelivery> {
	const delivery = restrictedDelivery("harmony_primary_delivery", "[Harmony: primary report was not retained for replay.]", isSource, restricted);
	pi.on("agent_end", (_event, ctx) => delivery.clear(ctx));
	pi.on("context", async (event, ctx) => {
		if (!current(ctx)) delivery.clear(ctx);
		const messages = await delivery.projectChecked(event.messages, ctx);
		if (messages) return { messages };
	});
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (delivery.used(ctx) || ctx.sessionManager.getBranch().some(entry => entry.type === "message" && restricted(entry.message))) {
			return { action: "stop" };
		}
	});
	pi.on("session_before_compact", ({ preparation }) => {
		if (preparation.messagesToSummarize.some(restricted) || preparation.turnPrefixMessages.some(restricted)) return { cancel: true };
	});
	pi.on("session_before_tree", ({ preparation }) => {
		if (preparation.userWantsSummary && preparation.entriesToSummarize.some(entry => entry.type === "message" && restricted(entry.message))) {
			return { cancel: true };
		}
	});
	return delivery;
}
