import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { JsonlSessionClient } from "../jsonl-session.ts";
import { assembleImage, isImage, validPdfPage } from "./image.ts";

const NAME = "harmony_view";
// A virtual selection can route follow-up requests to a physical text-only model.
const VIRTUAL_API = "pi-virtual";

function hasVision(model: ExtensionContext["model"]): boolean {
	return !!model && model.api !== VIRTUAL_API && model.input.includes("image");
}

export function registerVisualRead(pi: ExtensionAPI) {
	let model: ExtensionContext["model"];
	const refresh = (_event: unknown, ctx: ExtensionContext) => { model = ctx.model; };
	pi.on("session_start", refresh);
	pi.on("session_tree", refresh);
	pi.on("model_select", event => { model = event.model; });
	pi.on("before_agent_start", refresh);

	pi.registerTool({
		name: NAME,
		label: "Harmony View",
		// Hide the model-facing declaration, not the configured loadout. Pi
		// rebuilds the projection for requests without dropping pending tools.
		prepareLoadout: () => hasVision(model) ? undefined : { hiddenDeclarations: [NAME] },
		description: "View a PNG, JPEG, GIF, WebP, rasterized SVG, or one PDF page from the workspace. For PDF, use page to choose a one-based page (default 1). Use harmony_read for text.",
		parameters: Type.Object({
			path: Type.String({ minLength: 1, maxLength: 4096, description: "Workspace-relative path." }),
			page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000, description: "PDF only: one-based page number (default 1)." })),
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const selected = ctx.model;
			if (!hasVision(selected)) throw new Error("The selected model does not accept image input.");
			const client = new JsonlSessionClient(ctx.cwd, { HARMONY_TERMINAL_TRUSTED: "0" }, "Harmony view", true);
			const deadline = AbortSignal.timeout(15_000);
			const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
			let result;
			let image;
			try {
				result = await client.request("read.file", { ...params, view: "image" }, active);
				if (!isImage(result)) throw new Error("Invalid Harmony visual result.");
				image = await assembleImage(result, client, params.path, active);
			} finally {
				await client.close(true);
			}
			active.throwIfAborted();
			const current = ctx.model;
			if (!hasVision(current) || current?.provider !== selected?.provider ||
				current?.id !== selected?.id || current?.api !== selected?.api ||
				current?.baseUrl !== selected?.baseUrl) {
				throw new Error("The selected model changed before the image was ready; inspect the file again.");
			}
			const pdf = result.source_mime === "application/pdf" && validPdfPage(result);
			const title = pdf ? `Rendered PDF page ${result.page}/${result.page_count} as PNG.` :
				result.source_mime ? "Rendered SVG as PNG." : `Read image (${image.mimeType}).`;
			return {
				content: [{ type: "text" as const, text: title }, image],
				details: {
					kind: "image", mime: image.mimeType, bytes: result.total_bytes,
					...(result.source_mime ? { source_mime: result.source_mime } : {}),
					...(pdf ? { page: result.page, page_count: result.page_count, next_page: result.next_page } : {}),
				},
			};
		},
	});

}
