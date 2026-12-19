import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import interaction from "../../../extensions/host/interaction.ts";
import { Type } from "typebox";
import guidance from "../../../extensions/agents/guidance.ts";

export default function (pi: ExtensionAPI): void {
  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    options.contextFiles.push({
      path: "project-guidance.md",
      content: "PROJECT-GUIDANCE-FIXTURE",
    });
    options.contextFiles.push({
      path: "duplicate.md",
      content: "SHARED-GUIDANCE-FIXTURE\r\n",
    });
  });
  guidance(pi);
  if (process.env.HARMONY_FIXTURE_FORCE_PROMPT === "1") {
    pi.on("before_agent_start", () => ({
      systemPrompt: "OFFLINE-FORCED-PROMPT",
    }));
  }
  if (process.env.HARMONY_PRIMARY_AGENT !== undefined) interaction(pi);
  pi.registerTool({
    name: "fixture_step",
    label: "Fixture step",
    description: "Continue an offline fixture.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: "Step completed." }],
        details: {},
      };
    },
  });
  pi.registerProvider("guidance-fixture", {
    baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
    apiKey: "offline-fixture",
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
