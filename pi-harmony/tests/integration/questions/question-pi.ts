import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  captureTool,
  fixtureModel,
  type FixtureTool,
  toolContext,
} from "../../fixtures/pi.ts";
import { validateQuestions } from "../../../src/questions/form.ts";
import { registerQuestion } from "../../../extensions/tools/question.ts";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, base) => {
    try {
      let tool: FixtureTool | undefined;
      registerQuestion({
        ...pi,
        registerTool(definition) {
          tool = captureTool(definition);
        },
      });
      assert.ok(tool);
      const question = tool;
      let selected: string | undefined = "Blue";
      let typed: string | undefined = "Use violet";
      let prompts = 0;
      const ctx = toolContext(base, {
        hasUI: true,
        ui: {
          ...base.ui,
          async select(
            title: string,
            options: string[],
            opts?: { blockedKind?: string },
          ) {
            prompts++;
            assert.equal(title, "Which colour?");
            assert.deepEqual(options, [
              "Cancel question",
              "Blue",
              "Red",
              "Type a different answer",
            ]);
            assert.equal(opts?.blockedKind, "question");
            return selected;
          },
          async input(
            _title: string,
            _hint: string,
            opts?: { blockedKind?: string },
          ) {
            prompts++;
            assert.equal(opts?.blockedKind, "question");
            return typed;
          },
        },
      });
      const proposed = { question: "Which colour?", options: ["Blue", "Red"] };
      const execute = (
        params = proposed,
        context = ctx,
        signal?: AbortSignal,
      ) => question.execute("fixture", params, signal, undefined, context);
      assert.deepEqual((await execute()).details, {
        status: "answered",
        source: "option",
        answer: "Blue",
      });
      selected = "Type a different answer";
      assert.deepEqual((await execute()).details, {
        status: "answered",
        source: "text",
        answer: "Use violet",
      });
      selected = undefined;
      const cancelled = await execute(proposed, {
        ...ctx,
        abort() {
          assert.fail("Cancellation must reach the agent.");
        },
      });
      assert.deepEqual(cancelled.details, { status: "cancelled" });
      assert.match(
        JSON.stringify(cancelled.content),
        /operator cancelled.*Do not assume an answer/,
      );
      typed = undefined;
      assert.deepEqual(
        (
          await question.execute(
            "free",
            { question: proposed.question },
            undefined,
            undefined,
            ctx,
          )
        ).details,
        { status: "cancelled" },
      );
      const count = prompts;
      const aborted = await execute(proposed, ctx, AbortSignal.abort());
      assert.deepEqual(aborted.details, { status: "cancelled" });
      assert.match(
        JSON.stringify(aborted.content),
        /interrupted before it was shown/,
      );
      await assert.rejects(
        execute(proposed, { ...ctx, hasUI: false }),
        /interactive/,
      );
      await assert.rejects(
        execute({ ...proposed, options: ["Blue", "blue"] }),
        /distinct/,
      );
      assert.throws(
        () =>
          validateQuestions([{ id: "bad", header: "Bad", question: false }]),
        /valid questions/,
      );
      await assert.rejects(
        question.execute(
          "mixed",
          {
            ...proposed,
            questions: [{ id: "valid", header: "Form", question: "What?" }],
          },
          undefined,
          undefined,
          ctx,
        ),
        /not both/,
      );
      assert.equal(prompts, count);
      const model = fixtureModel("question-fixture", ["text"]);
      const changed = toolContext(base, {
        model,
        hasUI: true,
        ui: {
          ...base.ui,
          async select() {
            assert.fail("A superseded question must not open its dialog.");
          },
        },
      });
      const waiting = execute(proposed, changed);
      changed.model = fixtureModel("replacement", ["text"]);
      await assert.rejects(waiting, /selected model changed/);
      const interrupted = new AbortController();
      const late = toolContext(base, {
        model,
        hasUI: true,
        ui: {
          ...base.ui,
          async select() {
            interrupted.abort();
            return "Blue";
          },
        },
      });
      assert.deepEqual(
        (await execute(proposed, late, interrupted.signal)).details,
        { status: "cancelled" },
      );
      console.log(
        "Base Pi → Harmony Question: selection, free-form answer, cancellation and headless refusal verified",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
