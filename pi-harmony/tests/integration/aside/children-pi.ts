import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindSecondarySessionsAside } from "../../../src/sessions/children/aside.ts";
import {
  readAsideSources,
  setAsideVisible,
} from "../../../src/tui/aside/sources.ts";

export default function (pi: ExtensionAPI) {
  bindSecondarySessionsAside(pi);
  pi.on("session_start", (_event, ctx) => {
    setAsideVisible(pi, ctx, true);
    ctx.ui.notify("CHILD_ASIDE_READY", "info");
  });
  pi.registerCommand("child-aside-proof", {
    description: "Read sidebar metadata for the disposable session",
    async handler(_args, ctx) {
      ctx.ui.notify(
        "CHILD_ASIDE " + JSON.stringify(readAsideSources(pi, ctx)),
        "info",
      );
    },
  });
}
