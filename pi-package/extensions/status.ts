import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { request } from "../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "harmony_status",
		label: "Harmony Status",
		description: "Check whether the local Harmony backend is responding.",
		parameters: Type.Object({}),
		async execute(_id, _params, signal, _onUpdate, ctx) {
			const result = await request("status", ctx.cwd, signal);
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
		},
	});
}
