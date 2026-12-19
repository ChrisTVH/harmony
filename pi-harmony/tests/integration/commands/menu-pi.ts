import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";

export default function (pi: ExtensionAPI): void {
  let sharing = false;
  registerHarmonyCommands(pi, [
    {
      group: "preferences",
      action: "mode",
      description: "Change this session’s mode.",
      argument: {
        usage: "<strict|permissive>",
        required: true,
        valid: (value) => value === "strict" || value === "permissive",
        choices: () => [
          { value: "strict", label: "Strict" },
          { value: "permissive", label: "Permissive" },
        ],
      },
      async run(ctx, argument) {
        ctx.ui.notify("MODE_FIXTURE: " + argument, "info");
      },
    },
    {
      group: "knowledge",
      action: "archives",
      description: "List archives.",
      async run(ctx) {
        ctx.ui.notify("ARCHIVE_FIXTURE", "info");
      },
    },
    {
      group: "memory",
      action: "enable",
      menu: false,
      description: "Legacy enable.",
      async run() {
        throw new Error("Legacy row must not run from the menu.");
      },
    },
    {
      group: "memory",
      action: "disable",
      menu: false,
      description: "Legacy disable.",
      async run() {
        throw new Error("Legacy row must not run from the menu.");
      },
    },
    {
      group: "memory",
      action: "toggle",
      description: "Toggle sharing.",
      menu: () => ({
        label: "Global sharing: " + (sharing ? "On" : "Off"),
        stayOpen: true,
        detail:
          "Review sharing Memory with the current primary model for this session.",
      }),
      async run(ctx) {
        sharing = !sharing;
        ctx.ui.notify("SHARING_FIXTURE: " + sharing, "info");
      },
    },
    {
      group: "sessions",
      action: "manage",
      description: "Session fallback.",
      async run(ctx) {
        ctx.ui.notify("FALLBACK_FIXTURE: opened", "info");
      },
    },
    {
      group: "configuration",
      action: "edit",
      description: "Edit saved values.",
      menu: () => ({
        label: "Configure",
        directGroup: true,
      }),
      async run(ctx) {
        ctx.ui.notify("CONFIG_FIXTURE: direct", "info");
      },
    },
  ]);
  pi.on("session_start", (_event, ctx) =>
    ctx.ui.notify("HARMONY_MENU_READY", "info"),
  );
}
