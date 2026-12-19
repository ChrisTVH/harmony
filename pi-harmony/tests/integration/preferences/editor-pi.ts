import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import {
  observePreferences,
  registerPreferences,
} from "../../../src/preferences/operator.ts";
import { permissionCommands } from "../../../src/permissions/operator.ts";

export default function (pi: ExtensionAPI) {
  registerHarmonyCommands(pi, [
    ...registerPreferences(pi),
    ...permissionCommands(),
  ]);
  observePreferences(pi, (_owner, approvals, ctx) => {
    if (approvals.review.discovery)
      ctx.ui.notify("LIVE_DIRECTORY_REVIEW_ON", "info");
  });
  pi.on("session_start", (_event, ctx) =>
    ctx.ui.notify("PREFERENCES_EDITOR_READY", "info"),
  );
}
