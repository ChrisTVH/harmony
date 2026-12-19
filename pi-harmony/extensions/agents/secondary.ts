import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { confirmChoice, notifyOperator } from "../../src/tui/host/operator.ts";
import {
  registerSecondaryErrorRedaction,
  registerSecondaryHistory,
} from "../../src/agents/delegation/delivery.ts";
import { createSecondaryRuntime } from "../../src/agents/delegation/runtime.ts";

export default function (
  pi: ExtensionAPI,
  scratchRoot?: string,
): CommandRoute[] {
  const secondary = createSecondaryRuntime(pi, scratchRoot);
  if (!secondary) return [];
  pi.on("session_start", (_event, ctx) => secondary.retire(ctx));
  registerSecondaryErrorRedaction(pi);
  pi.on("model_select", (event, ctx) =>
    secondary.modelChanged(ctx, event.model, event.previousModel),
  );
  pi.on("session_tree", (_event, ctx) => secondary.retire(ctx));
  pi.on("session_shutdown", (_event, ctx) => secondary.retire(ctx));
  registerSecondaryHistory(
    pi,
    secondary.delivery,
    secondary.current,
    secondary.outbound,
  );
  pi.registerTool(secondary.tool);
  return [
    {
      group: "secondary",
      action: "cancel",
      description: "Discard the current secondary assignment.",
      async run(ctx) {
        const cancel = secondary.cancellation(ctx);
        if (!cancel)
          return notifyOperator(
            ctx.ui,
            "There is no pending secondary assignment in this session.",
            "info",
          );
        if (
          !(await confirmChoice(
            ctx.ui,
            "Cancel secondary assignment?",
            "Discard the pending assignment and its temporary context. Completed records and writes are not undone.",
          ))
        )
          return;
        const cancelled = await cancel();
        notifyOperator(
          ctx.ui,
          cancelled
            ? "Secondary assignment cancelled."
            : "The secondary assignment changed; nothing was cancelled.",
          cancelled ? "info" : "warning",
        );
      },
    },
  ];
}
