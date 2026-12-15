import { test } from "bun:test";
import assert from "node:assert/strict";
import { extractMemoryRequest } from "../../../src/memory/capture.ts";

test("Memory accepts only known states explicitly requested by the operator", () => {
	assert.deepEqual(extractMemoryRequest([
		"Ordinary text saying I prefer a different language.",
		"Recuerda que prefiero respuestas en español.",
		"Remember: detail=balanced",
		"Remember: health=SYNTHETIC-PRIVATE",
		"Remember: writing-examples=one",
	].join("\n")), {
		preferences: [{ slot: "language", value: "es" }, { slot: "detail", value: "balanced" }, { slot: "writing-examples", value: "one" }],
		omitted: true,
	});
});

test("Memory ignores quoted or fenced examples and conflicting declarations", () => {
	assert.deepEqual(extractMemoryRequest([
		"> Remember: language=de",
		"    Remember: language=pt",
		"~~~markdown",
		"Remember: language=fr",
		"~~~",
		"Remember: detail=brief",
		"Remember: detail=balanced",
		"Remember: detail=brief",
		"Remember: writing-format=bullets",
		"Remember: writing-format=bullets",
	].join("\n")), { preferences: [{ slot: "writing-format", value: "bullets" }], omitted: true });
	assert.deepEqual(extractMemoryRequest("x".repeat(16_385)), { preferences: [], omitted: false });
});
