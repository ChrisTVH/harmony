import assert from "node:assert/strict";
import { test } from "bun:test";
import { relevantMemoryTopics, skipMemoryForPrompt } from "../../../src/memory/relevance.ts";

test("Memory matches bounded current prompts by whole words in English and Spanish", () => {
	assert.deepEqual([...relevantMemoryTopics("Explíca esta función y sus pruebas.")], ["coding", "workflow"]);
	assert.deepEqual([...relevantMemoryTopics("What writing guidance applies?")], ["writing"]);
	assert.deepEqual([...relevantMemoryTopics("Read memory/workflow")], ["workflow"]);
	assert.deepEqual([...relevantMemoryTopics("What is 2 plus 2?")], []);
	assert.deepEqual([...relevantMemoryTopics("overwritten contesting postdocumentation")], []);
	assert.deepEqual([...relevantMemoryTopics("write " + "é".repeat(8192))], []);
});

test("quoted or fenced topic words do not grant relevance; natural coding requests can match", () => {
	assert.deepEqual([...relevantMemoryTopics("How does this code work?")], ["coding"]);
	assert.deepEqual([...relevantMemoryTopics("Explica cómo funciona este código")], ["coding"]);
	assert.deepEqual([...relevantMemoryTopics("Count this quote:\n> writing\ndocumentation")], []);
	assert.deepEqual([...relevantMemoryTopics("Count these characters: “writing documentation”")], []);
	assert.deepEqual([...relevantMemoryTopics("Count these lines:\n~~~md\nwriting and documentation\n~~~")], []);
	assert.deepEqual([...relevantMemoryTopics("> writing documentation\n\nExplica cómo funciona este código")], ["coding"]);
});

test("only a leading direct instruction opts out of Memory for a request", () => {
	assert.equal(skipMemoryForPrompt("Sin consultar Memory: pregunta sobre las pruebas"), true);
	assert.equal(skipMemoryForPrompt("\nWithout Memory: explain"), true);
	assert.equal(skipMemoryForPrompt("Don't use Memory; review this"), true);
	assert.equal(skipMemoryForPrompt("Sin Memory: " + "é".repeat(8192)), true);
	assert.equal(skipMemoryForPrompt("> Without Memory: quoted"), false);
	assert.equal(skipMemoryForPrompt("Explain this example: \nWithout Memory"), false);
	assert.equal(skipMemoryForPrompt("Without memory corruption, would the test still pass?"), false);
});
