import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { JsonlSessionClient } from "../transport/session.ts";
import { readDestination, readDeliveryFence, recipientLabel, sameDestination, transientRead } from "./delivery.ts";
import { readWithApproval } from "./approval.ts";
import { assembleImage } from "./image.ts";
import { parseImagePage } from "./schema.ts";

const NAME = "harmony_view";
// A virtual selection can route follow-up requests to a physical text-only model.
const VIRTUAL_API = "pi-virtual";

function hasVision(model: ExtensionContext["model"]): boolean {
	return !!model && model.api !== VIRTUAL_API && model.input.includes("image");
}

export function registerVisualRead(pi: ExtensionAPI): void {
	let model: ExtensionContext["model"];
	const refresh = (_event: unknown, ctx: ExtensionContext) => { model = ctx.model; };
	pi.on("session_start", refresh);
	pi.on("session_tree", refresh);
	pi.on("model_select", event => { model = event.model; });
	pi.on("before_agent_start", refresh);

	pi.registerTool({
		name: NAME,
		label: "Harmony View",
		executionMode: "sequential",
		// Hide the model-facing declaration, not the configured loadout. Pi
		// rebuilds the projection for requests without dropping pending tools.
		prepareLoadout: () => hasVision(model) ? undefined : { hiddenDeclarations: [NAME] },
		description: "View a PNG, JPEG, GIF, WebP, rasterized SVG, or one PDF page from the workspace. For PDF, use page to choose a one-based page (default 1). Use harmony_read for text.",
		parameters: Type.Object({
			path: Type.String({ minLength: 1, maxLength: 4096, description: "Workspace-relative path." }),
			page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000, description: "PDF only: one-based page number (default 1)." })),
		}, { additionalProperties: false }),
		async execute(id, params, signal, _onUpdate, ctx) {
			const selected = ctx.model;
			if (!selected || !hasVision(selected)) throw new Error("The selected model does not accept image input.");
			const destination = readDestination(selected);
			if (!destination) throw new Error("The selected model has no verified image destination.");
			const sameBranch = readDeliveryFence(ctx);
			const assertCurrent = (): void => {
				signal?.throwIfAborted();
				ctx.signal?.throwIfAborted();
				if (!sameBranch()) throw new Error("The image review no longer belongs to this session branch.");
				if (!hasVision(ctx.model) || !sameDestination(ctx.model, destination)) {
					throw new Error("The selected model changed; request the image again.");
				}
			};
			const client = new JsonlSessionClient(ctx.cwd, { HARMONY_TERMINAL_TRUSTED: "0" }, "Harmony view", true);
			let result;
			let image;
			try {
				const read = await readWithApproval(client, { ...params, view: "image" }, ctx, signal, {
					label: () => recipientLabel(destination), assertCurrent,
				});
				result = parseImagePage(read.result, params.page);
				assertCurrent();
				image = await assembleImage(result, client, params.path, read.active,
					read.kind === "reviewed" ? read.reviewId : undefined);
				read.active.throwIfAborted();
			} finally {
				await client.close(true);
			}
			signal?.throwIfAborted();
			assertCurrent();
			const frame = result;
			const pdf = frame.source_mime === "application/pdf";
			const title = pdf ? `Rendered PDF page ${frame.page}/${frame.page_count} as PNG.` :
				frame.source_mime ? "Rendered SVG as PNG." : `Read image (${image.mimeType}).`;
			return transientRead(ctx, id, destination, [{ type: "text", text: title }, image], {
				kind: "image", mime: image.mimeType, bytes: frame.total_bytes,
				...(frame.source_mime ? { source_mime: frame.source_mime } : {}),
				...(pdf ? { page: frame.page, page_count: frame.page_count, next_page: frame.next_page } : {}),
			});
		},
	});

}
