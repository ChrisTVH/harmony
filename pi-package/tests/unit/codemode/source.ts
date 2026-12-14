import assert from "node:assert/strict";
import { test } from "bun:test";
import { boundedScript } from "../../../src/codemode/source.ts";

test("Harmony Code Mode bounds the script, deadline and displayed output", () => {
	assert.deepEqual(boundedScript({ code: "return 7;" }), {
		code: "return 7;", timeoutMs: 180_000, outputBytes: 2000, waitMs: 120_000, background: false,
	});
	const job = boundedScript({ code: '// @options: {"background":true,"timeout":50,"timeout_ms":80}\nreturn 1;' });
	assert.equal(job.waitMs, 50);
	assert.equal(job.timeoutMs, 80);
	assert.equal(job.background, true);
	assert.equal(job.code, "return 1;");
	for (const code of [
		" ".repeat(32_769), "return '\0';", '// @options: {"timeout_ms":300001}\nreturn 1;',
		'// @options: {"max_output_tokens":4001}\nreturn 1;', '// @options: {"background":1}\nreturn 1;',
		"// @options: {}",
	]) assert.throws(() => boundedScript({ code }));
});
