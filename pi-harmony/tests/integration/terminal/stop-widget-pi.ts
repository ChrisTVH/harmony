import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  captureTool,
  fixtureModel,
  terminalFixtureCall,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";
import terminal from "../../../extensions/tools/terminal.ts";

export default function (pi: ExtensionAPI) {
  const tools = new Map<string, FixtureTool>();
  terminal({
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  });
  const model = fixtureModel("terminal-widget-fixture", ["text"]);
  pi.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey: "offline-fixture",
    api: model.api,
    models: [model],
  });
  pi.on("session_start", async (_event, base) => {
    const ctx = toolContext(base, {
      // Use the fixture's synthetic RPC review answer to seed a job;
      // Pi's real fullscreen widget handles the subsequent mouse event.
      mode: "rpc",
      ui: {
        ...base.ui,
        async select(_title, options) {
          return options.at(-1);
        },
      },
    });
    await terminalFixtureCall(
      tools,
      "harmony_exec_command",
      "widget-fixture",
      {
        command:
          'printf "%s" "$$" > widget-fixture.pid; printf PRIVATE_TERMINAL_FIXTURE; exec sleep 25',
        background: true,
        timeoutMs: 25000,
      },
      ctx,
    );
  });
}
