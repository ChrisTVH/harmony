import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { registerPreferences } from "../../../src/preferences/operator.ts";
import { registerInteraction } from "../../../extensions/host/interaction.ts";
import { registerMemory } from "../../../extensions/tools/memory.ts";
import { createSessionDashboard } from "../../../src/sessions/dashboard.ts";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import secondary from "../../../extensions/agents/secondary.ts";

export default function (pi: ExtensionAPI): void {
  if (process.env.HARMONY_PROJECT_KNOWLEDGE === "1") registerPreferences(pi);
  const interaction = registerInteraction(pi);
  const memory =
    process.env.HARMONY_MEMORY_ISOLATION_FIXTURE === "1"
      ? registerMemory(pi)
      : [];
  const delegation = secondary(pi, process.env.HARMONY_FIXTURE_SCRATCH_ROOT);
  if (process.env.HARMONY_FIXTURE_CHILD_BROWSER === "1") {
    const dashboard = createSessionDashboard();
    pi.registerCommand("session", {
      description: "Fixture session commands",
      handler: dashboard.command,
    });
  }
  registerHarmonyCommands(pi, [...interaction, ...memory, ...delegation]);

  const Start = Type.Object({
    action: Type.Literal("start"),
    task: Type.Literal("Revoke before wait"),
  });
  const Wait = Type.Object({ action: Type.Literal("wait") });
  const RevokeReview = Type.Object({
    action: Type.Literal("start"),
    task: Type.Literal("Rotate before review"),
  });
  const model = process.env.HARMONY_SECONDARY_MODEL ?? "";
  let rotate = false;
  let changed = false;
  pi.on("tool_call", (event) => {
    if (event.toolName !== "harmony_delegate") return;
    if (Value.Check(Start, event.input)) rotate = true;
    if (
      (rotate && Value.Check(Wait, event.input)) ||
      Value.Check(RevokeReview, event.input)
    ) {
      rotate = false;
      changed = true;
      process.env.HARMONY_SECONDARY_MODEL = model + "-changed";
    }
  });
  pi.on("tool_result", async (event) => {
    if (
      process.env.HARMONY_FIXTURE_CUT_REPORT === "1" &&
      event.toolName === "harmony_delegate" &&
      Value.Check(
        Type.Object({ harmony_secondary_delivery: Type.String() }),
        event.details,
      )
    ) {
      process.kill(process.pid, "SIGKILL");
    }
    const definition = process.env.HARMONY_FIXTURE_REVOKE_AT_DELIVERY;
    if (
      definition &&
      event.toolName === "harmony_delegate" &&
      Value.Check(
        Type.Object({ harmony_secondary_delivery: Type.String() }),
        event.details,
      )
    ) {
      await writeFile(definition, "Operator withdrew the old definition.\n");
      delete process.env.HARMONY_FIXTURE_REVOKE_AT_DELIVERY;
    }
    if (changed && event.toolName === "harmony_delegate") {
      changed = false;
      process.env.HARMONY_SECONDARY_MODEL = model;
    }
  });
  const switchRecipient = process.env.HARMONY_FIXTURE_SWITCH_RECIPIENT === "1";
  const verifyPin =
    switchRecipient || process.env.HARMONY_FIXTURE_SAVED_EFFORT === "1";
  const reasoning = {
    reasoning: true as const,
    compat: {
      thinkingFormat: "openai" as const,
      supportsReasoningEffort: true,
      maxTokensField: "max_completion_tokens" as const,
    },
    thinkingLevelMap: { high: "max", low: "low" },
  };
  const workerUrl = process.env.HARMONY_SECONDARY_ENDPOINT?.replace(
    /\/chat\/completions$/u,
    "",
  );
  if (workerUrl) {
    const common = {
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16384,
      maxTokens: 2048,
    };
    pi.registerProvider("worker-fixture", {
      baseUrl: workerUrl,
      apiKey: "registry-only-fixture-credential",
      api: "openai-completions",
      models: [
        {
          ...common,
          id: "primary",
          name: "Inherited worker",
          ...(verifyPin ? reasoning : { reasoning: false }),
        },
        { ...common, id: "precise", name: "Precise worker", reasoning: false },
        {
          ...common,
          id: "reasoning",
          name: "Reasoning worker",
          reasoning: true,
          compat: {
            thinkingFormat: "openai",
            supportsReasoningEffort: true,
            maxTokensField: "max_completion_tokens",
          },
          thinkingLevelMap: { high: "max" },
        },
      ],
    });
  }
  pi.registerProvider("primary-fixture", {
    baseUrl: process.env.HARMONY_PRIMARY_FIXTURE_ORIGIN ?? "",
    apiKey: "primary-fixture-credential",
    api: "openai-completions",
    models: (switchRecipient ? ["primary", "alternate"] : ["primary"]).map(
      (id) => ({
        id,
        name: id,
        ...(verifyPin ? reasoning : { reasoning: false }),
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16384,
        maxTokens: 1024,
      }),
    ),
  });
}
