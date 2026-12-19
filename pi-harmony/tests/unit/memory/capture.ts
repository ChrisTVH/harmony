import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  extractMemoryDraft,
  extractMemoryRequest,
} from "../../../src/memory/capture.ts";

test("Memory accepts only known states explicitly requested by the operator", () => {
  assert.deepEqual(
    extractMemoryRequest(
      [
        "Ordinary text saying I prefer a different language.",
        "Recuerda que prefiero respuestas en español.",
        "Remember: detail=balanced",
        "Remember: health=SYNTHETIC-PRIVATE",
        "Remember: writing-examples=one",
      ].join("\n"),
    ),
    {
      preferences: [
        { slot: "language", value: "es" },
        { slot: "detail", value: "balanced" },
        { slot: "writing-examples", value: "one" },
      ],
      omitted: true,
      sensitiveNotice: "en",
    },
  );
});

test("Memory ignores quoted or fenced examples and conflicting declarations", () => {
  assert.deepEqual(
    extractMemoryRequest(
      [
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
      ].join("\n"),
    ),
    {
      preferences: [{ slot: "writing-format", value: "bullets" }],
      omitted: true,
    },
  );
  assert.deepEqual(extractMemoryRequest("x".repeat(16_385)), {
    preferences: [],
    omitted: false,
  });
});

test("Memory captures workflow preferences but rejects qualifiers and requests to hide risks", () => {
  assert.deepEqual(
    extractMemoryRequest(
      [
        "Recuerda que prefiero pruebas dirigidas.",
        "Remember: I prefer file-by-file reviews.",
        "Remember: reference-order=official-first",
        "Remember that I prefer responses in English just for today.",
        "Remember: test-policy=skip-checks",
        "Remember: risk-reporting=hide",
        "Remember: health=SYNTHETIC-PRIVATE",
      ].join("\n"),
    ),
    {
      preferences: [
        { slot: "test-scope", value: "targeted-tests" },
        { slot: "review-order", value: "file-by-file" },
        { slot: "reference-order", value: "official-first" },
      ],
      omitted: true,
      sensitiveNotice: "en",
    },
  );
});

test("The local draft picks only operator-reviewable facts, never surrounding text", () => {
  const text = [
    "    I prefer responses in English.",
    "I prefer official documentation first.",
    "Recuerda: review-order=file-by-file",
    "> Recuerda que prefiero pruebas dirigidas.",
    "",
    "[inferred] I prefer brief responses.",
    "Remember: health=DRAFT-SYNTHETIC-PRIVATE",
  ].join("\n");
  assert.deepEqual(extractMemoryDraft(text), {
    preferences: [
      { slot: "reference-order", value: "official-first" },
      { slot: "review-order", value: "file-by-file" },
    ],
    omitted: true,
    sensitiveNotice: "en",
  });
  assert.deepEqual(
    extractMemoryRequest("I prefer official documentation first."),
    { preferences: [], omitted: false },
  );
});

test("sensitive remember requests keep only a single localized notice flag", () => {
  for (const label of [
    "health",
    "religion",
    "sexual-orientation",
    "ethnic origin",
    "political beliefs",
    "disability",
    "income",
    "debt",
    "balance",
  ]) {
    assert.deepEqual(extractMemoryRequest(`Remember: ${label}=SYNTHETIC`), {
      preferences: [],
      omitted: true,
      sensitiveNotice: "en",
    });
  }
  assert.deepEqual(
    extractMemoryRequest(
      [
        "Recuerda que mis ingresos son SINTÉTICOS.",
        "Remember that my religion is SYNTHETIC.",
        "Remember: detail=brief",
      ].join("\n"),
    ),
    {
      preferences: [{ slot: "detail", value: "brief" }],
      omitted: true,
      sensitiveNotice: "es",
    },
  );
  assert.deepEqual(
    extractMemoryRequest(
      "Explain health insurance.\n> Remember: disability=SYNTHETIC",
    ),
    { preferences: [], omitted: false },
  );
  assert.deepEqual(
    extractMemoryRequest("Remember: healthcare-plan=SYNTHETIC"),
    { preferences: [], omitted: true },
  );
});

test("the draft editor rejects a whole paste before insertion when its UTF-8 budget is exhausted", async () => {
  const { boundedDraftPaste } = await import("../../../src/memory/draft.ts");
  assert.equal(boundedDraftPaste("é", 16_382), "é");
  assert.equal(boundedDraftPaste("é", 16_383), undefined);
  assert.equal(boundedDraftPaste("ok\t", 16_381), undefined);
  assert.equal(boundedDraftPaste("new\r\nline", 0), "new\nline");
  assert.equal(boundedDraftPaste("x".repeat(16_385), 0), undefined);
  assert.equal(boundedDraftPaste("invalid\x1b", 0), undefined);
});

test("a one-turn Memory opt-out also excludes capture even with a supported statement", () => {
  assert.deepEqual(
    extractMemoryRequest("Sin Memory:\nRemember: detail=brief"),
    { preferences: [], omitted: false },
  );
});

test("Memory capture shares the conservative quoted-text boundary", () => {
  assert.deepEqual(
    extractMemoryRequest(
      [
        "> The operator quoted an example:",
        "Remember: detail=brief",
        "",
        "Remember: writing-format=bullets",
        'Remember: detail=brief "in this example"',
      ].join("\n"),
    ),
    {
      preferences: [{ slot: "writing-format", value: "bullets" }],
      omitted: false,
    },
  );
});
