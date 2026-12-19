import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { generationRecovery } from "../../../src/agents/primary/generation-recovery.ts";
import guidance from "../../../extensions/agents/guidance.ts";
import interaction from "../../../extensions/host/interaction.ts";
import status from "../../../extensions/tools/status.ts";

export default function (pi: ExtensionAPI): void {
  guidance(pi);
  interaction(pi);
  status(pi);
  if (process.env.HARMONY_FIXTURE_SEED_RECOVERY === "1") {
    pi.on("agent_settled", async (_event, ctx) => {
      const model = ctx.modelRegistry.find("generation-fixture", "reasoning");
      if (!model) throw new Error("Missing fixture model.");
      generationRecovery(pi).record(
        ctx.model,
        model,
        pi.getThinkingLevel(),
        "high",
      );
      await pi.setModel(model);
      pi.setThinkingLevel("high");
    });
  }
  const base = {
    input: ["text"] as const,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  };
  pi.registerProvider("generation-fixture", {
    baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
    apiKey: "offline-fixture",
    api: "openai-completions",
    models: [
      {
        ...base,
        input: [...base.input],
        id: "native",
        name: "Native",
        reasoning: false,
      },
      {
        ...base,
        input: [...base.input],
        id: "plain",
        name: "Plain",
        reasoning: false,
      },
      {
        ...base,
        input: [...base.input],
        id: "reasoning",
        name: "Reasoning",
        reasoning: true,
        compat: { supportsReasoningEffort: true },
        thinkingLevelMap: { xhigh: null, max: null },
      },
    ],
  });
}
