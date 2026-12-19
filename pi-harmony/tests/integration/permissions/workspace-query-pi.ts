import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInteraction } from "../../../extensions/host/interaction.ts";
import discovery from "../../../extensions/tools/discovery.ts";
import { registerPatchSyntax } from "../../../src/patch/syntax.ts";
import read from "../../../extensions/tools/read.ts";
import { workspaceQueryGroup } from "../../../src/interaction/workspace-query-group.ts";

export default function (pi: ExtensionAPI): void {
  const queries = workspaceQueryGroup();
  registerInteraction(pi, undefined, queries);
  discovery(pi, undefined, queries);
  read(pi, undefined, queries);
  registerPatchSyntax(pi);
  pi.registerProvider("workspace-fixture", {
    baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
    apiKey: "synthetic-fixture",
    api: "openai-completions",
    models: [
      {
        id: "local",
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
