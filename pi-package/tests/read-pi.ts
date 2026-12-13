import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import read from "../extensions/read.ts";
import { testPdf } from "./fixtures/read-pdf.ts";
import { testPng } from "./fixtures/read-png.ts";

export default function (pi: ExtensionAPI) {
	let tool: ToolDefinition | undefined;
	read({
		registerTool(definition: ToolDefinition) {
			tool = definition;
			pi.registerTool(definition);
		},
	} as ExtensionAPI);
	pi.on("session_start", async (_event, ctx) => {
		try {
			assert.ok(tool);
			assert.deepEqual(pi.getActiveTools(), ["harmony_read"]);
			const call = (params: object, context = ctx) => tool!.execute("read-fixture", params, undefined, undefined, context);
			const first = await call({ path: "note.txt", limit: 1 });
			assert.deepEqual(first.content, [{ type: "text", text: "1: first\n[Continue reading with offset: 2]" }]);
			const tail = await call({ path: "note.txt", offset: -1 });
			assert.deepEqual(tail.content, [{ type: "text", text: "3: third" }]);
			await assert.rejects(call({ path: "../outside.txt" }), /invalid_request/);
			await assert.rejects(call({ path: "shortcut" }), /unsafe_path/);
			await assert.rejects(call({ path: "." }), /not_regular_file/);
			await assert.rejects(call({ path: "binary" }), /unsupported_format/);
			const longLine = "x" + "🦀".repeat(5000) + "\r\n";
			const longPath = join(ctx.cwd, "fixture-long.txt");
			writeFileSync(longPath, longLine + "next", { flag: "wx" });
			try {
				let cursor: number | null = null;
				let combined = "";
				do {
					const offset: number | null = cursor;
					const response = await call(offset === null ? { path: "fixture-long.txt" } :
						{ path: "fixture-long.txt", offset: 1, line_byte_offset: offset });
					const part = (response.details as { oversized: { excerpt: string; line_byte_offset: number; next_line_byte_offset: number | null } }).oversized;
					assert.equal(part.line_byte_offset, offset ?? 0);
					const shown = response.content[0];
					assert.ok(shown?.type === "text");
					const quoted = shown.text.split("\n", 1)[0]!.split("] ", 2)[1]!;
					assert.equal(JSON.parse(quoted), part.excerpt);
					combined += part.excerpt;
					cursor = part.next_line_byte_offset;
					if (cursor !== null) assert.match(shown.text, new RegExp(`Continue this line with offset: 1, line_byte_offset: ${cursor}`));
					else assert.match(shown.text, /Continue reading with offset: 2/);
				} while (cursor !== null);
				assert.equal(combined, longLine);
				await assert.rejects(call({ path: "fixture-long.txt", offset: 1, line_byte_offset: 2 }), /UTF-8 character boundary/);
			} finally {
				unlinkSync(longPath);
			}
			const png = testPng();
			assert.ok(png.length > 46_080);
			const imagePath = join(ctx.cwd, "fixture-image.txt");
			writeFileSync(imagePath, png, { flag: "wx" });
			try {
				const vision = { ...ctx, model: { ...ctx.model, input: ["text", "image"] } } as ExtensionContext;
				const image = await call({ path: "fixture-image.txt" }, vision);
				assert.deepEqual(image.content[1], { type: "image", data: png.toString("base64"), mimeType: "image/png" });
				assert.deepEqual(image.details, { kind: "image", mime: "image/png", bytes: png.length });
				const textOnly = { ...ctx, model: { ...ctx.model, input: ["text"] } } as ExtensionContext;
				await assert.rejects(call({ path: "fixture-image.txt" }, textOnly), /does not accept image input/);
				await assert.rejects(call({ path: "fixture-image.txt", limit: 1 }), /only available for text/);
			} finally {
				unlinkSync(imagePath);
			}
			const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="red"/></svg>';
			const svgPath = join(ctx.cwd, "fixture.SVG");
			writeFileSync(svgPath, svg, { flag: "wx" });
			try {
				const vision = { ...ctx, model: { ...ctx.model, input: ["text", "image"] } } as ExtensionContext;
				const rendered = await call({ path: "fixture.SVG" }, vision);
				const source = await call({ path: "fixture.SVG", limit: 1 });
				assert.deepEqual(rendered.content[0], { type: "text", text: "Rendered SVG as PNG." });
				assert.equal((rendered.details as { source_mime?: string }).source_mime, "image/svg+xml");
				const attachment = rendered.content[1];
				assert.ok(attachment?.type === "image");
				assert.equal(attachment.mimeType, "image/png");
				const png = Buffer.from(attachment.data, "base64");
				assert.equal(png.readUInt32BE(16), 24);
				assert.equal(png.readUInt32BE(20), 16);
				assert.deepEqual(source.content, [{ type: "text", text: `1: ${svg}` }]);
			} finally {
				unlinkSync(svgPath);
			}
			if (process.env.HARMONY_TEST_PDF === "1") {
				const pdf = join(ctx.cwd, "fixture-pdf.bin");
				writeFileSync(pdf, testPdf(true), { flag: "wx" });
				try {
					const text = await call({ path: "fixture-pdf.bin" });
					assert.match(JSON.stringify(text.content), /Harmony PDF text fixture/);
					assert.equal((text.details as { next_page: number }).next_page, 2);
					const blank = await call({ path: "fixture-pdf.bin", page: 2 });
					assert.match(JSON.stringify(blank.content), /No extractable text/);
					const vision = { ...ctx, model: { ...ctx.model, input: ["text", "image"] } } as ExtensionContext;
					const image = await call({ path: "fixture-pdf.bin", page: 2, pdf_mode: "image" }, vision);
					assert.match(JSON.stringify(image.content[0]), /PDF page 2\/2/);
					const attachment = image.content[1];
					assert.ok(attachment?.type === "image");
					assert.equal(attachment.mimeType, "image/png");
					const png = Buffer.from(attachment.data, "base64");
					assert.ok(png.length > 46_080, "PDF renders must exercise multiple JSONL frames");
					assert.equal(png.readUInt32BE(16), 768);
					assert.equal(png.readUInt32BE(20), 512);
					await assert.rejects(call({ path: "fixture-pdf.bin", page: 3 }), /pdf_page_out_of_range/);
					await assert.rejects(call({ path: "fixture-pdf.bin", page: 2, pdf_mode: "image", offset: 1 }), /only available in PDF text mode/);
					await assert.rejects(call({ path: "note.txt", page: 2 }), /only to PDF/);
					console.log("Base Pi → Harmony: PDF text, visual page, next page, and error contracts OK");
				} finally {
					unlinkSync(pdf);
				}
			}
			console.log("Base Pi → Harmony: text, multipart input, SVG attachment, and XML source OK");
			process.exit(0);
		} catch (error) {
			console.error(error);
			process.exit(1);
		}
	});
}
