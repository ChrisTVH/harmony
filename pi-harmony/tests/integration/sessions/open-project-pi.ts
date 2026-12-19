import {
  admitChildTurn,
  completeChildTurn,
} from "../../../src/sessions/children/journal.ts";
import {
  claimSecondaryRound,
  prepareSecondaryRound,
  protectChildParent,
  saveSecondaryRound,
} from "../../../src/sessions/children/rounds.ts";
import { basename } from "node:path";
import { registerSessionRetention } from "../../../extensions/host/session-retention.ts";
import { registerSessionDashboard } from "../../../extensions/host/session-dashboard.ts";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI): Promise<void> {
  const file = process.env.SESSION_SWITCH_WITNESS;
  if (!file) return;
  const retention =
    process.env.SESSION_PRUNE_FIXTURE === "1"
      ? registerSessionRetention(pi)
      : undefined;
  registerHarmonyCommands(pi, [
    ...(retention?.routes ?? []),
    ...(await registerSessionDashboard(pi, retention?.restore)),
  ]);
  pi.on("session_start", async (_event, ctx) => {
    const home = process.env.HOME!;
    if (
      ctx.sessionManager.getSessionId() === process.env.SESSION_CHILD_FIXTURE
    ) {
      const seal = "a".repeat(64),
        pin = {
          provider: "fixture",
          model: "fixture",
          thinking: "off" as const,
        };
      const check = () => {};
      const round = await prepareSecondaryRound(
        ctx,
        home,
        seal,
        undefined,
        "Synthetic child topic",
        { initial: pin, bind: () => seal },
      );
      await claimSecondaryRound(ctx, home, round, check);
      protectChildParent(pi, ctx, round, check);
      const identity = {
        id: round.sessionId,
        cwd: ctx.cwd,
        parentSession: ctx.sessionManager.getSessionFile()!,
        ...pin,
      };
      const turn = await admitChildTurn(home, identity, 1, "Synthetic prompt");
      const reply = await completeChildTurn(
        home,
        identity,
        turn,
        "Synthetic reply",
      );
      await saveSecondaryRound(pi, ctx, home, round, seal, check, reply.digest);
    }
    ctx.ui.notify("SWITCH_FIXTURE_READY: " + basename(ctx.cwd), "info");
    writeFileSync(
      file,
      JSON.stringify({
        pid: process.pid,
        id: ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
        root: process.env.HARMONY_READ_ROOT,
        patch: process.env.HARMONY_APPLY_PATCH_ROOT,
      }),
    );
  });
}
