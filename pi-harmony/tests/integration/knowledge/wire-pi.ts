import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import harmony from "../../../index.ts";

export default function (pi: ExtensionAPI): void {
  harmony(pi);
  pi.registerProvider("knowledge-fixture", {
    baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
    apiKey: "fixture",
    api: "openai-completions",
    models: [
      {
        id: "fixture",
        name: "Knowledge fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16384,
        maxTokens: 1024,
      },
    ],
  });
}
