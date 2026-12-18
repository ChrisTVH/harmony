import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Model } from "@earendil-works/pi-ai";
import { secondaryEndpoint } from "../../../src/agents/delegation/config.ts";
import { pinSecondaryPngRecipient } from "../../../src/agents/delegation/generation.ts";
import { parseReply, requestBoundedCompletion } from "../../../src/agents/delegation/provider.ts";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { reviewDelegatedPng } from "../../../src/agents/delegation/visual-review.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X1sAAAAASUVORK5CYII=";
const path = "fixture.png";
const testRecipient = { label: "worker/fixture", verify: () => {} };
const frame = {
	kind: "delegated_image_preview", path, mime: "image/png", revision: "1:2:3:4:5:6:7",
	source_sha256: "a".repeat(64), preview_sha256: createHash("sha256").update(Buffer.from(png, "base64")).digest("hex"), data: png,
};

function fixture(action: "accept" | "hidden" | "resized" | "abort", controller: AbortController, label = "worker/fixture") {
	const writes: string[] = [];
	let prompts = 0;
	const ui = {
		async custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: (approved: boolean) => void) => {
			render(width: number): readonly string[]; handleInput(data: string): void; dispose(): void;
		}) {
			prompts++;
			const terminal = { rows: 30, columns: 90, write: (text: string) => writes.push(text) };
			const terminalSize = { terminal };
			let accepted: boolean | undefined;
			const component = factory(terminalSize, { fg: (_kind: string, text: string) => text }, {
				matches: (key: string, binding: string) => binding.endsWith(key),
			}, approval => { accepted = approval; });
			try {
				if (action !== "hidden") {
					const lines = component.render(90);
					assert.ok(lines.some(line => line.startsWith("\x1b_Ga=T,")));
					assert.ok(lines.some(line => line.includes(label)));
				}
				if (action === "resized") terminal.rows = 10;
				if (action === "abort") controller.abort();
				component.handleInput("confirm");
				if (accepted === undefined) component.handleInput("cancel");
				return accepted;
			} finally { component.dispose(); }
		},
	};
	return { ctx: { hasUI: true, mode: "tui", ui } as unknown as ExtensionContext, writes, prompts: () => prompts };
}

async function withKitty(run: () => Promise<void>) {
	const previous = getCapabilities();
	setCapabilities({ ...previous, images: "kitty" });
	try { await run(); } finally { setCapabilities(previous); }
}

test("only a visible PNG with the reviewed identity and bytes can be returned", () => withKitty(async () => {
	for (const mode of ["accept", "hidden", "resized", "abort"] as const) {
		const controller = new AbortController();
		const host = fixture(mode, controller);
		let loads = 0;
		const result = await reviewDelegatedPng(host.ctx, path, path, testRecipient, controller.signal,
			async () => {}, async () => { loads++; return frame; });
		if (mode === "accept") {
			assert.ok(result);
			assert.deepEqual(Object.keys(result).sort(), ["discard", "take"]);
			assert.deepEqual(await result.take(controller.signal), frame);
			await assert.rejects(result.take(controller.signal), /no longer available/u);
		} else assert.equal(result, undefined, mode);
		assert.equal(loads, mode === "accept" ? 3 : 1);
		assert.equal(host.prompts(), 1);
		assert.equal(host.writes.length, mode === "hidden" ? 0 : 1);
		if (mode !== "hidden") assert.match(host.writes[0]!, /a=d,d=I/i);
	}
}));

test("PNG review refuses mismatches, changed previews, and a revoked recipient", () => withKitty(async () => {
	const controller = new AbortController();
	const host = fixture("accept", controller);
	const run = (current: () => Promise<void>, load: () => Promise<unknown>) =>
		reviewDelegatedPng(host.ctx, path, path, testRecipient, controller.signal, current, load);
	await assert.rejects(run(async () => {}, async () => ({ ...frame, preview_sha256: "0".repeat(64) })), /Invalid secondary PNG/u);
	assert.equal(host.prompts(), 0);
	let loads = 0;
	await assert.rejects(run(async () => {}, async () => ++loads === 1 ? frame :
		{ ...frame, revision: "1:9:3:4:5:6:7" }), /approved PNG changed/u);
	await assert.rejects(run(async () => {
		if (host.prompts() === 2) throw new Error("Recipient revoked.");
	}, async () => frame), /Recipient revoked/u);
}));

test("RPC and an unassigned PNG never open a review or load any bytes", () => withKitty(async () => {
	const controller = new AbortController();
	const host = fixture("accept", controller);
	const noLoad = async () => assert.fail("must not load");
	assert.equal(await reviewDelegatedPng({ ...host.ctx, mode: "rpc" }, path, path, testRecipient,
		controller.signal, async () => {}, noLoad), undefined);
	assert.equal(await reviewDelegatedPng(host.ctx, path, "other.png", testRecipient,
		controller.signal, async () => {}, noLoad), undefined);
	assert.equal(host.prompts(), 0);
}));

test("one approved synthetic 1×1 PNG reaches only the local fixture without a resend", () => withKitty(async () => {
	const imageUrl = "data:image/png;base64," + png;
	const packet = {
		model: "fixture-vision", stream: false, store: false, max_completion_tokens: 64,
		messages: [{ role: "user", content: [
			{ type: "text", text: "Synthetic local transport fixture." },
			{ type: "image_url", image_url: { url: imageUrl } },
		] }],
	};
	let packets = 0;
	let failure: unknown;
	const server = createServer(async (req, res) => {
		try {
			packets++;
			assert.equal(req.socket.localAddress, "127.0.0.1");
			assert.equal(req.url, "/chat/completions");
			assert.equal(req.method, "POST");
			assert.equal(req.headers.authorization, undefined);
			assert.deepEqual(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8")), packet);
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
				model: packet.model,
				choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Synthetic receipt." } }],
			}));
		} catch (error) { failure ??= error; res.writeHead(400).end(); }
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		assert.ok(address && typeof address === "object" && address.address === "127.0.0.1");
		const origin = "http://127.0.0.1:" + address.port;
		const endpoint = secondaryEndpoint({
			HARMONY_SECONDARY_ENDPOINT: origin + "/chat/completions", HARMONY_SECONDARY_MODEL: packet.model,
		});
		const model: Model<"openai-completions"> = {
			id: packet.model, name: "Synthetic visual fixture", provider: "fixture", api: "openai-completions",
			baseUrl: origin, input: ["text", "image"], reasoning: false, contextWindow: 4096, maxTokens: 64,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const controller = new AbortController();
		const signal = controller.signal;
		const host = fixture("accept", controller, packet.model);
		const recipient = pinSecondaryPngRecipient({ getAll: () => [model] }, endpoint, () => endpoint);
		assert.ok(recipient);
		// This is the only payload allowed by the fixture: no filesystem input,
		// environment-selected recipient, provider credential or model tools.
		const reviewed = await reviewDelegatedPng(host.ctx, path, path, recipient, signal,
			async () => {}, async () => frame);
		assert.ok(reviewed);
		assert.equal((await reviewed.take(signal)).data, png);
		const bytes = Buffer.from(png, "base64");
		assert.equal(bytes.readUInt32BE(16), 1);
		assert.equal(bytes.readUInt32BE(20), 1);
		recipient.verify(signal);
		const reply = await requestBoundedCompletion(endpoint, JSON.stringify(packet), signal);
		if (failure) throw failure;
		assert.deepEqual(parseReply(reply, packet.model), { kind: "answer", text: "Synthetic receipt." });
		assert.equal(packets, 1);
	} finally {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
}));

test("a PNG permit reserves its sole use before rechecking, even on failure", () => withKitty(async () => {
	const controller = new AbortController();
	const host = fixture("accept", controller);
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	let loads = 0;
	const permit = await reviewDelegatedPng(host.ctx, path, path, testRecipient, controller.signal, async () => {}, async () => {
		if (++loads === 3) { entered.resolve(); await finish.promise; }
		return loads === 3 ? { ...frame, source_sha256: "f".repeat(64) } : frame;
	});
	assert.ok(permit);
	const original = assert.rejects(permit.take(controller.signal), /approved PNG changed/u);
	await entered.promise;
	await assert.rejects(permit.take(controller.signal), /no longer available/u);
	finish.resolve();
	await original;
	await assert.rejects(permit.take(controller.signal), /no longer available/u);
	assert.equal(loads, 3);
}));

test("a PNG permit cannot be taken after cancellation, recipient revocation or discard", () => withKitty(async () => {
	for (const cause of ["cancelled", "revoked", "discarded"] as const) {
		const controller = new AbortController();
		const host = fixture("accept", controller);
		let valid = true;
		const recipient = { ...testRecipient, verify() { if (!valid) throw new Error("Recipient changed."); } };
		const permit = await reviewDelegatedPng(host.ctx, path, path, recipient, controller.signal,
			async () => {}, async () => frame);
		assert.ok(permit);
		if (cause === "cancelled") controller.abort();
		if (cause === "revoked") valid = false;
		if (cause === "discarded") permit.discard();
		await assert.rejects(permit.take(new AbortController().signal), /no longer available|Recipient changed/u, cause);
		await assert.rejects(permit.take(new AbortController().signal), /no longer available/u, cause);
	}
}));

test("discarding a PNG permit aborts its in-flight local recheck", () => withKitty(async () => {
	const controller = new AbortController();
	const host = fixture("accept", controller);
	const entered = Promise.withResolvers<AbortSignal>();
	let calls = 0;
	const permit = await reviewDelegatedPng(host.ctx, path, path, testRecipient, controller.signal, async () => {}, async signal => {
		if (++calls !== 3) return frame;
		return new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			entered.resolve(signal);
		});
	});
	assert.ok(permit);
	const taking = assert.rejects(permit.take(new AbortController().signal), { name: "AbortError" });
	const active = await entered.promise;
	permit.discard();
	assert.equal(active.aborted, true);
	await taking;
	await assert.rejects(permit.take(new AbortController().signal), /no longer available/u);
	assert.equal(calls, 3);
}));
