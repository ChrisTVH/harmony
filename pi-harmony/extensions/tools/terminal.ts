import { bindAsideSource } from "../../src/tui/aside/sources.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  registerHarmonyCommands,
  type CommandRoute,
} from "../../src/commands/router.ts";
import {
  registerTerminalHistory,
  terminalDelivery,
} from "../../src/terminal/delivery.ts";
import { registerTerminalNotices } from "../../src/terminal/jobs.ts";
import type { ScratchAccess } from "../../src/scratch/runtime.ts";
import { createTerminalRuntime } from "../../src/terminal/runtime.ts";

export function registerTerminal(
  pi: ExtensionAPI,
  scratch?: ScratchAccess,
): CommandRoute[] {
  registerTerminalHistory(pi);
  const terminal = createTerminalRuntime(pi, scratch);
  if (!terminal) return [];
  bindAsideSource(pi, "Background work", (ctx) => {
    const jobs = terminal.activeJobs(ctx);
    if (!jobs) return [];
    return [
      ...(jobs.running ? [jobs.running + " Terminal running"] : []),
      ...(jobs.stopping ? [jobs.stopping + " Terminal stop pending"] : []),
      ...(jobs.finished ? [jobs.finished + " Terminal finished"] : []),
    ];
  });
  registerTerminalNotices(pi);
  pi.on("session_shutdown", (_event, ctx) => terminal.retire(ctx, true));
  pi.on("session_tree", (_event, ctx) => terminal.retire(ctx, false));
  pi.on("model_select", terminal.onModelSelect);
  pi.on("agent_end", (_event, ctx) => terminalDelivery.clear(ctx));
  pi.registerTool(terminal.exec);
  pi.registerTool(terminal.input);
  pi.registerTool(terminal.status);
  return terminal.routes;
}

export default function (pi: ExtensionAPI): void {
  registerHarmonyCommands(pi, registerTerminal(pi));
}
