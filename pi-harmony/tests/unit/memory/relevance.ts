import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  relevantMemoryTopics,
  relevantProjectPreferences,
  skipMemoryForPrompt,
} from "../../../src/memory/relevance.ts";

test("Memory matches bounded current prompts by whole words in English and Spanish", () => {
  assert.deepEqual(
    [...relevantMemoryTopics("Explíca esta función y sus pruebas.")],
    ["coding", "workflow"],
  );
  assert.deepEqual(
    [...relevantMemoryTopics("What writing guidance applies?")],
    ["writing"],
  );
  assert.deepEqual(
    [...relevantMemoryTopics("Read memory/workflow")],
    ["workflow"],
  );
  assert.deepEqual([...relevantMemoryTopics("What is 2 plus 2?")], []);
  assert.deepEqual(
    [...relevantMemoryTopics("overwritten contesting postdocumentation")],
    [],
  );
  assert.deepEqual([...relevantMemoryTopics("write " + "é".repeat(8192))], []);
});

test("quoted or fenced topic words do not grant relevance; natural coding requests can match", () => {
  assert.deepEqual(
    [...relevantMemoryTopics("How does this code work?")],
    ["coding"],
  );
  assert.deepEqual(
    [...relevantMemoryTopics("Explica cómo funciona este código")],
    ["coding"],
  );
  assert.deepEqual(
    [...relevantMemoryTopics("Count this quote:\n> writing\ndocumentation")],
    [],
  );
  assert.deepEqual(
    [
      ...relevantMemoryTopics(
        "Count these characters: “writing documentation”",
      ),
    ],
    [],
  );
  assert.deepEqual(
    [
      ...relevantMemoryTopics(
        "Count these lines:\n~~~md\nwriting and documentation\n~~~",
      ),
    ],
    [],
  );
  assert.deepEqual(
    [
      ...relevantMemoryTopics(
        "> writing documentation\n\nExplica cómo funciona este código",
      ),
    ],
    ["coding"],
  );
});

test("only a leading direct instruction opts out of Memory for a request", () => {
  assert.equal(
    skipMemoryForPrompt("Sin consultar Memory: pregunta sobre las pruebas"),
    true,
  );
  assert.equal(skipMemoryForPrompt("\nWithout Memory: explain"), true);
  assert.equal(skipMemoryForPrompt("Don't use Memory; review this"), true);
  assert.equal(skipMemoryForPrompt("Sin Memory: " + "é".repeat(8192)), true);
  assert.equal(skipMemoryForPrompt("> Without Memory: quoted"), false);
  assert.equal(
    skipMemoryForPrompt("Explain this example: \nWithout Memory"),
    false,
  );
  assert.equal(
    skipMemoryForPrompt(
      "Without memory corruption, would the test still pass?",
    ),
    false,
  );
});

test("project test-scope matches testing instructions, not broad workflow or quoted text", () => {
  for (const prompt of [
    "Ejecuta las pruebas dirigidas",
    "What test-scope applies?",
    "Review the test suite",
  ]) {
    assert.equal(
      relevantProjectPreferences(prompt).has("test-scope"),
      true,
      prompt,
    );
  }
  for (const prompt of [
    "Review the workflow",
    "> Run tests",
    'Count the words in "Run tests"',
    "~~~md\nRun tests\n~~~",
    "Count: 'Run\ntests'",
    "Count: «Run\ntests»",
    "Write docs",
    "Sin Memory: ejecuta las pruebas",
    "unrelated " + "é".repeat(8192),
  ]) {
    assert.equal(
      relevantProjectPreferences(prompt).has("test-scope"),
      false,
      prompt,
    );
  }
});

test("project review order is relevant only to the operator's review instructions", () => {
  for (const prompt of [
    "Do a code review and run tests.",
    "Haz una revisión de código.",
  ]) {
    assert.ok(relevantProjectPreferences(prompt).has("review-order"), prompt);
  }
  for (const prompt of [
    "Run tests.",
    "Summarize this code.",
    "> haz una revisión de código",
    "Count 'code review'.",
    "Sin Memory: haz una revisión de código.",
  ]) {
    assert.ok(!relevantProjectPreferences(prompt).has("review-order"), prompt);
  }
  assert.deepEqual(
    [...relevantProjectPreferences("Code review and pruebas.")],
    ["test-scope", "review-order"],
  );
});

test("reference order follows the current request, not quoted or tool-like text", () => {
  for (const prompt of [
    "Compare official documentation.",
    "Contrasta las fuentes primarias.",
  ]) {
    assert.deepEqual(
      [...relevantProjectPreferences(prompt)],
      ["reference-order"],
    );
  }
  for (const prompt of [
    "Fix the source code.",
    "> Consulta la documentación.",
    "Count 'official documentation'.",
    "Sin Memory: contrasta las fuentes.",
  ]) {
    assert.ok(
      !relevantProjectPreferences(prompt).has("reference-order"),
      prompt,
    );
  }
});

test("Memory recognizes integral review requests outside quotes in both selectors", () => {
  for (const prompt of [
    "Haremos una revisión integral de calidad y seguridad.",
    "Do a comprehensive quality and security review.",
  ]) {
    assert.deepEqual([...relevantMemoryTopics(prompt)], ["workflow"]);
    assert.deepEqual([...relevantProjectPreferences(prompt)], ["review-order"]);
  }
  for (const prompt of [
    "Count: «revision integral\nde calidad y seguridad»",
    "Count: 'code review'",
    "Fix the source code.",
  ]) {
    assert.equal(relevantMemoryTopics(prompt).has("workflow"), false);
    assert.equal(relevantProjectPreferences(prompt).has("review-order"), false);
  }
});
