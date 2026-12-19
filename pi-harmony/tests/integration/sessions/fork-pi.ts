import { strict as assert } from "node:assert";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import { registerSessionDashboard } from "../../../extensions/host/session-dashboard.ts";
import registerRead from "../../../extensions/tools/read.ts";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import {
  projectReadDelivery,
  transientExternalRead,
  WITHHELD,
} from "../../../src/read/delivery.ts";

const model = {
  provider: "fixture",
  id: "fixture",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1",
};
const protectedText = "SYNTHETIC FORK ONE-TIME FILE CONTENT";

export default async function (pi: ExtensionAPI): Promise<void> {
  const output = process.env.FORK_WITNESS;
  if (!output) return;
  registerRead(pi);
  registerHarmonyCommands(pi, await registerSessionDashboard(pi));
  let checkRetired: (() => Promise<boolean>) | undefined;
  let retired: boolean | undefined;
  pi.on("session_shutdown", async ({ reason }) => {
    if (reason === "fork" && checkRetired) {
      retired = await checkRetired();
      writeFileSync(output + ".retired", JSON.stringify(retired));
    }
  });
  pi.on("session_start", async ({ reason }, ctx) => {
    // No provider is called. Exercise the production delivery fence under
    // the same Pi session manager that the real /fork command replaces.
    const context = {
      ...ctx,
      model: model as NonNullable<ExtensionContext["model"]>,
    };
    if (reason === "startup") {
      const stage = (toolCallId: string) => [
        {
          role: "toolResult",
          toolName: "harmony_read",
          toolCallId,
          ...transientExternalRead(
            context,
            toolCallId,
            model,
            protectedText,
            () => {},
          ),
        },
      ];
      // Positive control: the original one-time recipient really could
      // receive the fixture. Leave a second delivery pending for teardown.
      assert.ok(
        JSON.stringify(
          await projectReadDelivery(stage("fork-control"), context),
        ).includes(protectedText),
      );
      const messages = stage("fork-pending");
      checkRetired = async () =>
        (await projectReadDelivery(messages, context)) === undefined;
    }
    const results = ctx.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult"
          ? [entry.message]
          : [],
      );
    const projected = (await projectReadDelivery(results, context)) ?? results;
    writeFileSync(
      output,
      JSON.stringify({
        reason,
        pid: process.pid,
        cwd: ctx.cwd,
        root: process.env.HARMONY_READ_ROOT,
        patch: process.env.HARMONY_APPLY_PATCH_ROOT,
        rules: process.env.HARMONY_PERMISSION_RULES,
        id: ctx.sessionManager.getSessionId(),
        file: ctx.sessionManager.getSessionFile(),
        parent: ctx.sessionManager.getHeader()?.parentSession,
        harmonyForkCommands: pi
          .getCommands()
          .filter((command) => command.name === "fork")
          .map((command) => command.source),
        keptReceipt: projected.some((message) =>
          JSON.stringify(message.content).includes(WITHHELD),
        ),
        protectedReplay: JSON.stringify(projected).includes(protectedText),
      }),
    );
    ctx.ui.notify("FORK_FIXTURE_READY: " + reason, "info");
  });
}
