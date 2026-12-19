import assert from "node:assert/strict";
import { test } from "bun:test";
import { reviewWebBatch } from "../../../src/codemode/effects/web/web-batch-review.ts";
import type { InteractionContext } from "../../../src/interaction/lifecycle.ts";
import type { SearchPlan } from "../../../src/web/request-plan.ts";

const model = {
  provider: "fixture",
  id: "native",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:1",
};
const item: SearchPlan = {
  kind: "search",
  query: "x".repeat(440) + " end-of-query",
  providers: ["fixture"],
};

test("a paginated batch item cannot be selected early by a forged reply", async () => {
  let shown = 0;
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    ui: {
      async select(_title, choices) {
        shown++;
        assert.ok(
          choices.includes("Next page") && !choices.includes("Select item"),
        );
        return "Select item";
      },
    },
  };
  assert.equal(
    await reviewWebBatch(
      ctx,
      model,
      [item],
      new AbortController().signal,
      () => {},
    ),
    undefined,
  );
  assert.equal(shown, 1);
});

test("review can navigate back without sending before the final confirmation", async () => {
  const answers = [
    "Next page",
    "Previous page",
    "Next page",
    "Select item",
    "Send 1 selected request",
  ];
  let shown = 0;
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    ui: {
      async select(title, choices) {
        const choice = answers.at(shown++);
        assert.ok(choice && choices.includes(choice));
        if (choice === "Select item") assert.match(title, /end-of-query/u);
        if (choice.startsWith("Send"))
          assert.match(title, /One-time result recipient/u);
        return choice;
      },
    },
  };
  assert.deepEqual(
    await reviewWebBatch(
      ctx,
      model,
      [item],
      new AbortController().signal,
      () => {},
    ),
    [true],
  );
  assert.equal(shown, answers.length);
});
