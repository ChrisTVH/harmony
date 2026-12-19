import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import harmony from "../../../index.ts";

export default function (pi: ExtensionAPI): void {
  const origin = process.env.HARMONY_ROLES_FIXTURE_ORIGIN;
  if (!origin) throw new Error("The offline roles fixture needs a provider.");
  const base = {
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16384,
    maxTokens: 1024,
  };
  pi.registerProvider("roles-primary", {
    baseUrl: origin + "/primary",
    apiKey: "fixture-primary-key",
    api: "openai-completions",
    models: [
      { ...base, id: "native", name: "Native" },
      { ...base, id: "tuned", name: "Tuned primary" },
    ],
  });
  pi.registerProvider("roles-worker", {
    baseUrl: origin + "/worker",
    apiKey: "fixture-registry-only-key",
    api: "openai-completions",
    models: [
      { ...base, id: "precise", name: "Configured worker" },
      { ...base, id: "tuned", name: "Inherited worker" },
    ],
  });
  harmony(pi);
  if (process.env.HARMONY_FIXTURE_BLOCK_NESTED_STATUS === "1")
    pi.on("tool_call", (event) => {
      if (event.parentToolCallId && event.toolName === "harmony_status") {
        return { block: true, reason: "Fixture read-only hook." };
      }
    });
}
