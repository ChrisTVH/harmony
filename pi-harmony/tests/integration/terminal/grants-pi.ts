import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import terminal from "../../../extensions/tools/terminal.ts";
import { registerPreferences } from "../../../src/preferences/operator.ts";
import { permissionCommands } from "../../../src/permissions/operator.ts";
import { terminalDelivery } from "../../../src/terminal/delivery.ts";
import {
  captureTool,
  fixtureModel,
  registeredTool,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";

export default function (pi: ExtensionAPI) {
  let lastSession: string | undefined;
  registerPreferences(pi);
  const tools = new Map<string, FixtureTool>();
  terminal({
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  });
  pi.registerCommand("fixture-terminal-grants", {
    description: "Exercise isolated Terminal approvals with the local backend.",
    async handler(step, ctx) {
      if (step === "revoke") {
        const revoke = permissionCommands().find(
          (entry) => entry.action === "revoke",
        );
        assert.ok(revoke);
        await revoke.run(ctx);
        assert.ok(lastSession);
        const current = toolContext(ctx, {
          model: fixtureModel("terminal-grant-fixture", ["text"]),
        });
        await assert.rejects(
          () =>
            registeredTool(tools, "harmony_terminal_status").execute(
              "check-revoked",
              { sessionId: lastSession },
              undefined,
              undefined,
              current,
            ),
          /output scope changed/u,
        );
      } else {
        const context = toolContext(ctx, {
          model: fixtureModel("terminal-grant-fixture", ["text"]),
        });
        const name = "harmony_exec_command";
        const network = step.startsWith("network-");
        const run = () =>
          registeredTool(tools, name).execute(
            step,
            {
              command: "git --version",
              shell: "sh",
              timeoutMs: 5_000,
              requiresNetwork: network,
              ...(network && {
                networkOrigins:
                  step === "network-other"
                    ? ["http://example.org"]
                    : ["https://registry.npmjs.org"],
              }),
            },
            undefined,
            undefined,
            context,
          );
        if (step === "network-cancel" || step === "network-with-saved") {
          await assert.rejects(run, /not approved|cancel/iu);
          ctx.ui.notify("TERMINAL_GRANT_CHECKED " + step);
          return;
        }
        const result = await run();
        const receipt = {
          role: "toolResult",
          toolName: name,
          toolCallId: step,
          ...result,
        };
        const response = await terminalDelivery.projectChecked(
          [receipt],
          context,
        );
        const first = response?.[0]?.content[0];
        assert.equal(first?.type, "text");
        assert.ok(first && "text" in first);
        if (step === "reuse") lastSession = JSON.parse(first.text).session_id;
        assert.match(first.text, /git version/u);
        assert.equal(
          await terminalDelivery.projectChecked([receipt], context),
          undefined,
        );
      }
      ctx.ui.notify("TERMINAL_GRANT_CHECKED " + step);
    },
  });
}
