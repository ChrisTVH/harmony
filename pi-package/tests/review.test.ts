import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reviewPages } from "../src/review.ts";

test("a silent UI cannot hold approval open", async () => {
	let provided: AbortSignal | undefined;
	const ctx = { ui: { select(_title: string, _options: string[], opts: { signal: AbortSignal; timeout: number }) {
		provided = opts.signal;
		assert.ok(opts.timeout > 0 && opts.timeout <= 35);
		return new Promise<string>(() => {});
	} } } as ExtensionContext;
	assert.equal(await reviewPages(ctx, "Review", "Example", "Allow", undefined, 35), false);
	assert.ok(provided?.aborted);
});

test("cancellation discards a pending decision", async () => {
	const caller = new AbortController();
	const ctx = { ui: { async select() { caller.abort(); return "Allow"; } } } as unknown as ExtensionContext;
	assert.equal(await reviewPages(ctx, "Review", "Example", "Allow", caller.signal), false);
});
