import assert from "node:assert/strict";
import { test } from "bun:test";
import { prepareSearch } from "../../../src/web/request-plan.ts";
import type { request } from "../../../src/transport/request.ts";

test("Codex is excluded from mediated plans but present for explicit interactive review", async () => {
	const available = [{ id: "firecrawl", name: "Firecrawl", state: "available" },
		{ id: "codex", name: "Codex (Luna)", state: "available" }];
	const requestProviders: typeof request = async operation => {
		assert.equal(operation, "websearch.providers");
		return { providers: available };
	};
	const foreground = await prepareSearch("fixture", "foreground", "/", undefined, true, requestProviders);
	assert.deepEqual(foreground.providers, ["firecrawl", "codex"]);
	const batch = await prepareSearch("fixture", "batch", "/", undefined, false, requestProviders);
	assert.deepEqual(batch.providers, ["firecrawl"]);
});
