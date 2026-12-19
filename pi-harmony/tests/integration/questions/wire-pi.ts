import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import interaction from "../../../extensions/host/interaction.ts";
import { registerQuestion } from "../../../extensions/tools/question.ts";

export default function (pi: ExtensionAPI): void {
  interaction(pi);
  registerQuestion(pi);
  pi.registerTool({
    name: "fixture_marker",
    label: "Fixture marker",
    description: "Report if a sibling tool actually runs.",
    parameters: Type.Object({}),
    async execute() {
      console.log("FIXTURE_SIBLING_EXECUTED");
      return {
        content: [{ type: "text", text: "Sibling executed" }],
        details: {},
      };
    },
  });
  const origin = process.env.HARMONY_FIXTURE_ORIGIN;
  if (!origin) throw new Error("Missing fixture origin.");
  pi.registerProvider("harmony-question-fixture", {
    baseUrl: origin,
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
