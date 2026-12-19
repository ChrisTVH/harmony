import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInteraction } from "../../../extensions/host/interaction.ts";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import { registerPreferences } from "../../../src/preferences/operator.ts";
import { registerSecret } from "../../../extensions/tools/secret.ts";
import { registerMemory } from "../../../extensions/tools/memory.ts";

export default function (pi: ExtensionAPI): void {
  registerInteraction(pi);
  const preferences =
    process.env.HARMONY_FIXTURE_PREFERENCES === "1"
      ? registerPreferences(pi)
      : [];
  const memory =
    process.env.HARMONY_SECRET_MEMORY_FIXTURE === "1" ? registerMemory(pi) : [];
  registerHarmonyCommands(pi, [
    ...preferences,
    ...registerSecret(pi),
    ...memory,
  ]);
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.notify("HARMONY_SECRET_TEST_READY");
  });
  const baseUrl = process.env.HARMONY_FIXTURE_ORIGIN;
  if (!baseUrl) throw new Error("Missing local fixture origin.");
  pi.registerProvider("harmony-secret-fixture", {
    baseUrl,
    apiKey: "fixture",
    api: "openai-completions",
    models: [
      {
        id: "fixture",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 1024,
      },
    ],
  });
}
