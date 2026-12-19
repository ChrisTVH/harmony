import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import discovery from "../../../extensions/tools/discovery.ts";
import interaction from "../../../extensions/host/interaction.ts";
import question from "../../../extensions/tools/question.ts";
import read from "../../../extensions/tools/read.ts";
import { registerPreferences } from "../../../src/preferences/operator.ts";

export default function (pi: ExtensionAPI) {
  if (process.env.HARMONY_FIXTURE_STANDING_PREFERENCES === "1")
    registerPreferences(pi);
  interaction(pi);
  if (process.env.HARMONY_FIXTURE_QUESTIONS === "1") question(pi);
  read(pi);
  discovery(pi);
  for (const side of ["one", "two"]) {
    pi.registerProvider(`harmony-${side}`, {
      baseUrl: `${process.env.HARMONY_FIXTURE_ORIGIN}/${side}/v1`,
      apiKey: "offline-fixture",
      api: "openai-completions",
      models: [
        {
          id: "vision",
          name: "Fixture Vision",
          reasoning: false,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 1024,
        },
      ],
    });
  }
}
