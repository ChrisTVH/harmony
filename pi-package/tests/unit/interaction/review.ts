import { restrictedDelivery } from "../../../src/interaction/delivery.ts";
import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reviewPages } from "../../../src/interaction/review.ts";
import { cancelInteraction } from "../../../src/interaction/lifecycle.ts";

test("approval stays open without a UI deadline and requires an exact choice", async () => {
	let reply!: (value: string) => void;
	const ctx = { hasUI: true, ui: { select(_title: string, _options: string[], opts: { signal: AbortSignal; timeout?: number }) {
		assert.equal(opts.timeout, undefined);
		assert.equal(opts.signal.aborted, false);
		return new Promise<string>(resolve => { reply = resolve; });
	} } } as ExtensionContext;
	const decision = reviewPages(ctx, "Review", "Example", "Allow");
	const marker = Symbol();
	assert.equal(await Promise.race([decision, new Promise(resolve => setTimeout(() => resolve(marker), 35))]), marker);
	reply("Allow");
	assert.equal(await decision, true);
});

test("cancellation discards a pending decision and releases a session", async () => {
	let late!: (value: string) => void;
	let aborts = 0;
	const ctx = { hasUI: true, abort() { aborts++; }, ui: {
		select() { return new Promise(resolve => { late = resolve; }); },
	} } as unknown as ExtensionContext;
	const decision = reviewPages(ctx, "Review", "Example", "Allow");
	await Promise.resolve();
	await assert.rejects(reviewPages(ctx, "Review", "Second", "Allow"), /already pending/);
	cancelInteraction(ctx);
	assert.equal(await decision, false);
	late("Allow");
	assert.equal(aborts, 1);
	const next = reviewPages(ctx, "Review", "Next", "Allow");
	await Promise.resolve();
	late("Allow");
	assert.equal(await next, true);
});

test("the caller cannot reply affirmatively after abort", async () => {
	const caller = new AbortController();
	const ctx = { hasUI: true, ui: { async select() { caller.abort(); return "Allow"; } } } as unknown as ExtensionContext;
	assert.equal(await reviewPages(ctx, "Review", "Example", "Allow", caller.signal), false);
});

test("a reply from the previous branch is not an approval", async () => {
	let leaf = "before";
	let reply!: (value: string) => void;
	const ctx = { hasUI: true, sessionManager: { getLeafId: () => leaf }, ui: {
		select() { return new Promise<string>(resolve => { reply = resolve; }); },
	} } as unknown as ExtensionContext;
	const decision = reviewPages(ctx, "Review", "Example", "Allow");
	await Promise.resolve();
	leaf = "after";
	reply("Allow");
	assert.equal(await decision, false);
});


test("delivery fences cannot survive a branch or destination reset", () => {
	let leaf = "a";
	const ctx = { sessionManager: { getLeafId: () => leaf } } as Parameters<ReturnType<typeof restrictedDelivery>["fence"]>[0];
	const delivery = restrictedDelivery("marker", "withheld", () => true);
	const start = delivery.fence(ctx);
	expect(start()).toBe(true);
	leaf = "b";
	expect(start()).toBe(false);
	leaf = "a";
	delivery.clear(ctx);
	expect(start()).toBe(false);
	expect(delivery.fence(ctx)()).toBe(true);
});
