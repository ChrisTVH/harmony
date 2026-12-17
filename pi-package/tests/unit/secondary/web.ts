import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scopedSecondaryWeb } from "../../../src/agents/delegation/scoped-web.ts";
import { HarmonyError, type request } from "../../../src/transport/request.ts";

const url = "https://example.org/";
const context = { sessionManager: {} } as ExtensionContext;
const permit = async () => {};
const approve = async () => "once" as const;
async function withWeb(fn: () => Promise<void>) {
	const env = process.env;
	const binary = env.HARMONY_BIN;
	const enabled = env.HARMONY_WEBFETCH_ENABLED;
	env.HARMONY_BIN = process.execPath;
	env.HARMONY_WEBFETCH_ENABLED = "1";
	try { await fn(); }
	finally {
		for (const [key, value] of Object.entries({ HARMONY_BIN: binary, HARMONY_WEBFETCH_ENABLED: enabled })) {
			if (value === undefined) delete env[key];
			else env[key] = value;
		}
	}
}

test("secondary Web rechecks that the feature is still enabled after awaiting policy", () => withWeb(async () => {
	const backend: typeof request = async () => assert.fail("The revoked resource must not reach the backend.");
	const scope = scopedSecondaryWeb([url], [], backend);
	assert.ok(scope);
	await assert.rejects(scope.execute(context, "Fixture", "web.fetch", url, new AbortController().signal, async () => {
		await Promise.resolve();
		process.env.HARMONY_WEBFETCH_ENABLED = "0";
	}, approve), /no longer assigned/u);
	assert.equal(scope.hasDispatch(), false);
}));

test("aborting an in-flight secondary Web request forwards cancellation and does not retry", () => withWeb(async () => {
	const controller = new AbortController();
	const dispatched = Promise.withResolvers<void>();
	let sends = 0;
	const backend: typeof request = async (operation, _cwd, signal) => {
		if (operation === "webfetch.prepare") return { url };
		assert.equal(operation, "webfetch.get");
		assert.equal(signal, controller.signal);
		sends++;
		return new Promise((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			dispatched.resolve();
		});
	};
	const scope = scopedSecondaryWeb([url], [], backend);
	assert.ok(scope);
	const result = scope.execute(context, "Fixture", "web.fetch", url, controller.signal, permit, approve);
	const rejected = assert.rejects(result, { name: "AbortError" });
	await dispatched.promise;
	controller.abort();
	await rejected;
	assert.deepEqual(await scope.execute(context, "Fixture", "web.fetch", url, new AbortController().signal, permit, approve),
		{ status: "web_already_requested" });
	assert.equal(sends, 1);
}));

test("ordinary Web failure returns a bounded receipt, not the backend message or another send", () => withWeb(async () => {
	let sends = 0;
	const scope = scopedSecondaryWeb([url], [], async operation => {
		if (operation === "webfetch.prepare") return { url };
		sends++;
		throw new HarmonyError("fixture", "http_status", "SYNTHETIC_SERVER_DETAILS");
	});
	assert.ok(scope);
	const signal = new AbortController().signal;
	assert.deepEqual(await scope.execute(context, "Fixture", "web.fetch", url, signal, permit, approve),
		{ status: "web_fetch_unavailable" });
	assert.deepEqual(await scope.execute(context, "Fixture", "web.fetch", url, signal, permit, approve),
		{ status: "web_already_requested" });
	assert.equal(sends, 1);
}));
