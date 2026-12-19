import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { refreshPlan, registerPlan } from "../../../extensions/tools/plan.ts";
import { Type } from "typebox";
import {
  captureTool,
  type FixtureTool,
  checked,
  toolContext,
} from "../../fixtures/pi.ts";
import {
  ENTRY,
  StepsSchema,
  validateSteps,
  type Step,
} from "../../../src/plan/state.ts";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, base) => {
    const fixture = mkdtempSync(join(tmpdir(), "harmony-plan-"));
    try {
      let manager = SessionManager.create(fixture, fixture);
      manager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Plan fixture" }],
        timestamp: Date.now(),
      });
      const before = manager.getLeafId();
      assert.ok(before);
      const widget: { lines?: string[] } = {};
      const readWidget = (): string[] | undefined => widget.lines;
      let tool: FixtureTool | undefined;
      registerPlan({
        ...pi,
        on() {
          return () => {};
        },
        registerCommand() {},
        registerTool(definition) {
          tool = captureTool(definition);
        },
        appendEntry(type: string, data: unknown) {
          manager.appendCustomEntry(type, data);
        },
      });
      assert.ok(tool);
      const planTool = tool;
      const context = () =>
        toolContext(base, {
          hasUI: true,
          sessionManager: manager,
          ui: {
            ...base.ui,
            setWidget(_key, lines) {
              widget.lines = Array.isArray(lines) ? lines : undefined;
            },
          },
        });
      const Details = Type.Object({
        revision: Type.Union([Type.String(), Type.Null()]),
        steps: StepsSchema,
        status: Type.String(),
      });
      const execute = async (params: unknown) =>
        checked(
          Details,
          (
            await planTool.execute(
              "fixture",
              params,
              undefined,
              undefined,
              context(),
            )
          ).details,
        );
      const replace = (revision: string | null, steps: Step[]) =>
        execute({ action: "replace", revision, steps });
      const steps: [Step, Step] = [
        { id: "design", text: "Trace the layout", status: "in_progress" },
        { id: "check", text: "Verify the layout", status: "pending" },
      ];

      refreshPlan(context());
      assert.equal(readWidget(), undefined);
      const common = await replace(null, steps);
      assert.ok(common.revision && common.status === "updated");
      assert.match(readWidget()?.[0] ?? "", /0\/2/);
      const same = await replace(common.revision, steps);
      assert.equal(same.status, "unchanged");
      assert.equal(same.revision, common.revision);
      await assert.rejects(
        replace(common.revision, [steps[0], steps[0]]),
        /unique/,
      );
      await assert.rejects(
        replace(common.revision, [{ ...steps[0], text: "line\nbreak" }]),
        /one visible line/,
      );
      await assert.rejects(
        execute({ action: "list", steps: [] }),
        /List takes no arguments/,
      );
      assert.throws(
        () =>
          validateSteps([{ id: "bad", status: "unknown", text: "Rejected" }]),
        /valid steps/,
      );
      const a = await replace(common.revision, [
        { ...steps[0], status: "completed" },
        steps[1],
      ]);
      assert.match(readWidget()?.[0] ?? "", /1\/2/);
      assert.equal((await replace(common.revision, [])).status, "stale");

      manager.branch(common.revision);
      refreshPlan(context());
      assert.match(readWidget()?.[0] ?? "", /0\/2/);
      const b = await replace(common.revision, [
        { ...steps[0], status: "blocked" },
        steps[1],
      ]);
      assert.notEqual(a.revision, b.revision);
      assert.match(readWidget()?.join("\n") ?? "", /! \[design\]/);
      const sessionFile = manager.getSessionFile();
      assert.ok(sessionFile);

      manager = SessionManager.open(sessionFile, fixture);
      refreshPlan(context());
      assert.deepEqual((await execute({ action: "list" })).steps, b.steps);
      assert.match(readWidget()?.join("\n") ?? "", /! \[design\]/);
      assert.ok(a.revision);
      manager.branch(a.revision);
      refreshPlan(context());
      assert.deepEqual((await execute({ action: "list" })).steps, a.steps);
      const cleared = await replace(a.revision, []);
      assert.equal(cleared.status, "updated");
      assert.equal(readWidget(), undefined);
      manager.branch(before);
      refreshPlan(context());
      assert.equal((await execute({ action: "list" })).revision, null);
      assert.equal(readWidget(), undefined);
      assert.equal(
        manager
          .getEntries()
          .filter((e) => e.type === "custom" && e.customType === ENTRY).length,
        4,
      );
      console.log(
        "Base Pi SessionManager → Harmony Plan: branch, revision, clear and disk resume verified",
      );
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      rmSync(fixture, { recursive: true, force: true });
      process.exit(process.exitCode ?? 0);
    }
  });
}
