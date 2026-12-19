import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { StepsSchema } from "../../../src/plan/state.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { registerPlan } from "../../../extensions/tools/plan.ts";
import provenance from "../../../extensions/tools/web/web-provenance.ts";
import { SUMMARY_CONTEXT_NOTE } from "../../../src/web/shared/provenance.ts";

const Payload = Type.Object({
  model: Type.String(),
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Optional(Type.Unknown()),
    }),
  ),
  tools: Type.Array(
    Type.Object({ function: Type.Object({ name: Type.String() }) }),
  ),
});
const PlanReply = Type.Object({
  steps: StepsSchema,
  status: Type.String(),
  revision: Type.Union([Type.String(), Type.Null()]),
});

export default async function (pi: ExtensionAPI): Promise<void> {
  const mode = process.env.HARMONY_PLAN_FIXTURE_MODE;
  if (mode === "seed") {
    pi.on("session_start", () => {
      const manager = SessionManager.create(
        process.cwd(),
        process.env.HARMONY_PLAN_FIXTURE_SESSIONS,
      );
      manager.appendMessage({
        role: "user",
        content: "Original fixture turn",
        timestamp: Date.now(),
      });
      manager.appendCompaction("Offline reference summary", null, 10);
      console.log("HARMONY_PLAN_SEED " + manager.getSessionFile());
      process.exit(0);
    });
    return;
  }
  provenance(pi);
  registerPlan(pi);
  let turn = 0;
  const server = createServer(async (request, response) => {
    try {
      const payload = checked(
        Payload,
        JSON.parse(
          Buffer.concat(await Array.fromAsync(request)).toString("utf8"),
        ),
      );
      assert.ok(
        payload.tools.some((tool) => tool.function.name === "harmony_plan"),
      );
      assert.ok(
        payload.messages.some(
          (message) =>
            message.role === "user" &&
            JSON.stringify(message.content).includes(SUMMARY_CONTEXT_NOTE) &&
            JSON.stringify(message.content).includes(
              "Offline reference summary",
            ),
        ),
      );
      const plan =
        turn === 0
          ? undefined
          : checked(
              PlanReply,
              JSON.parse(
                String(
                  payload.messages.findLast(
                    (message) => message.role === "tool",
                  )?.content,
                ),
              ),
            );
      let args: unknown;
      if (mode === "resume") {
        if (turn === 0) args = { action: "list" };
        else assert.equal(plan?.steps[0]?.status, "completed");
      } else if (turn === 0) {
        args = {
          action: "replace",
          revision: null,
          steps: [{ id: "check", text: "Check output", status: "in_progress" }],
        };
      } else if (turn === 1) {
        assert.equal(plan?.status, "updated");
        args = {
          action: "replace",
          revision: plan?.revision,
          steps: [{ id: "check", text: "Check output", status: "completed" }],
        };
      } else {
        assert.equal(plan?.steps[0]?.status, "completed");
      }

      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: payload.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (args) {
        const call = {
          index: 0,
          id: `call_plan_${mode}_${turn}`,
          type: "function",
          function: { name: "harmony_plan", arguments: JSON.stringify(args) },
        };
        response.end(
          chunk({ role: "assistant", tool_calls: [call] }, null) +
            chunk({}, "tool_calls") +
            "data: [DONE]\n\n",
        );
      } else {
        console.log("HARMONY_PLAN_WIRE " + mode);
        response.end(
          chunk({ role: "assistant", content: "Fixture verified." }, null) +
            chunk({}, "stop") +
            "data: [DONE]\n\n",
        );
      }
      turn++;
    } catch (error) {
      console.error(error);
      response.writeHead(500);
      response.end("Offline fixture validation failed");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  pi.on("session_shutdown", () => {
    server.close();
    server.closeAllConnections();
  });
  pi.registerProvider("harmony-plan-fixture", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "fixture",
    api: "openai-completions",
    models: [
      {
        id: "local",
        name: "Plan Fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 1024,
      },
    ],
  });
}
