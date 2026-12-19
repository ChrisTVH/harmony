import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import interaction from "../../../extensions/host/interaction.ts";
import { registerSkillCommand } from "../../../src/skills/command.ts";
import sources from "../../../extensions/host/authorized-sources.ts";
import { grantStore } from "../../../src/permissions/store.ts";
import { registerPreferences } from "../../../src/preferences/operator.ts";

export default function (pi: ExtensionAPI): void {
  interaction(pi);
  registerPreferences(pi);
  sources(pi);
  registerSkillCommand(pi);
  let externalReturns = 0;
  pi.on("tool_result", async (event) => {
    if (event.toolName !== "harmony_read_external" || event.isError) return;
    if (
      event.input.path === "vanish.txt" &&
      process.env.HARMONY_EXTERNAL_DIRECTORY_PILOT === "1"
    ) {
      const root = process.env.HARMONY_EXTERNAL_READ_ROOT;
      if (root) await rm(join(root, "vanish.txt"));
      return;
    }
    if (event.input.path !== "note.txt") return;
    if (++externalReturns !== 3) return;
    // Synthetic operator revocation before the staged receipt goes to the provider.
    const store = grantStore();
    for (const grant of store.list()) store.revoke(grant.key);
  });
  pi.registerProvider("authority-fixture", {
    baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
    apiKey: "fixture",
    api: "openai-completions",
    models: [
      {
        id: "local",
        name: "Authority fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 1024,
      },
    ],
  });
}
