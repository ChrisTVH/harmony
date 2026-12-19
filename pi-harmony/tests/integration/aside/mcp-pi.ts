import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAsideData } from "../../../src/tui/aside/data.ts";

export default async function (pi: ExtensionAPI) {
  const { read: snapshot, ready } = createAsideData(pi);
  pi.on("session_start", (_event, ctx) => {
    const marker = process.env.HARMONY_FIXTURE_MCP_MODULE;
    if (!marker) return;
    const runtime = join(
      dirname(process.argv[1]!),
      "extensions/mcp/runtime.js",
    );
    const cached = Boolean(createRequire(import.meta.url).cache[runtime]);
    writeFileSync(marker, JSON.stringify({ mode: ctx.mode, cached }));
  });
  pi.registerCommand("aside-state", {
    description: "Read synthetic fixture sidebar",
    async handler(_args, ctx) {
      ctx.ui.notify("ASIDE_FIXTURE " + JSON.stringify(snapshot(ctx)), "info");
    },
  });
  await ready;
}
