import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInteraction } from "../../../extensions/host/interaction.ts";
import { registerPreferences } from "../../../src/preferences/operator.ts";
import { registerMemory } from "../../../extensions/tools/memory.ts";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import { registerOrchestration } from "../../../extensions/agents/orchestration.ts";

export default function (pi: ExtensionAPI): void {
  registerInteraction(pi);
  registerOrchestration(pi);
  if (process.env.HARMONY_FIXTURE_ROOT_MEMORY === "1") {
    registerHarmonyCommands(pi, [
      ...registerPreferences(pi),
      ...registerMemory(pi),
    ]);
  } else if (process.env.HARMONY_FIXTURE_PYRAMID_KNOWLEDGE === "1") {
    registerHarmonyCommands(pi, registerPreferences(pi));
  }
  pi.registerProvider("primary-fixture", {
    baseUrl: process.env.HARMONY_PRIMARY_FIXTURE_ORIGIN ?? "",
    apiKey: "root-fixture-credential",
    api: "openai-completions",
    models: [
      {
        id: "primary",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16384,
        maxTokens: 1024,
      },
    ],
  });
}
