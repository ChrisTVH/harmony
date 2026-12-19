import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import terminal from "../../../extensions/tools/terminal.ts";
import { generationRecovery } from "../../../src/agents/primary/generation-recovery.ts";
import { setTemporaryModel } from "../../../src/agents/primary/model-transition.ts";
import {
  captureTool,
  checked,
  terminalFixtureCall,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";

const Job = Type.Object({
  session_id: Type.String(),
  background_job: Type.Number(),
});
const pause = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopped(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 50 && alive(pid); attempt++) await pause(25);
  assert.equal(alive(pid), false, "terminal fixture process remained alive");
}

export default function (pi: ExtensionAPI): void {
  const tools = new Map<string, FixtureTool>();
  let complete: Parameters<
    ExtensionAPI["registerCommand"]
  >[1]["getArgumentCompletions"];
  let stop:
    ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  terminal({
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
    registerCommand(name, command) {
      if (name === "harmony") {
        stop = command.handler;
        complete = command.getArgumentCompletions;
      }
      pi.registerCommand(name, command);
    },
  });
  const base = {
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
    reasoning: false,
  };
  pi.registerProvider("terminal-lifecycle-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture",
    api: "openai-completions",
    models: [
      { ...base, id: "native", name: "Native" },
      { ...base, id: "override", name: "Override" },
    ],
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const notices: string[] = [];
      const operator = toolContext(ctx, {
        hasUI: true,
        ui: {
          ...ctx.ui,
          notify(text) {
            notices.push(text);
          },
          async select(_title, options) {
            return options.at(-1);
          },
        },
      });
      Object.defineProperty(operator, "model", { get: () => ctx.model });
      const commandContext: ExtensionCommandContext = {
        ...operator,
        getSystemPromptOptions() {
          throw new Error("Unexpected prompt query.");
        },
        async waitForIdle() {
          throw new Error("Unexpected wait for model.");
        },
        async newSession() {
          throw new Error("Unexpected session replacement.");
        },
        async fork() {
          throw new Error("Unexpected fork.");
        },
        async navigateTree() {
          throw new Error("Unexpected tree action.");
        },
        async switchSession() {
          throw new Error("Unexpected session switch.");
        },
        async reload() {
          throw new Error("Unexpected reload.");
        },
      };
      const pidFrom = async (marker: string): Promise<number> => {
        const path = join(ctx.cwd, marker);
        let pid = 0;
        for (let attempt = 0; attempt < 50 && pid <= 1; attempt++) {
          try {
            pid = Number(readFileSync(path, "utf8"));
          } catch {
            /* The child has not written its PID file yet. */
          }
          if (pid <= 1) await pause(25);
        }
        assert.ok(pid > 1 && alive(pid));
        return pid;
      };
      const exec = async (
        marker: string,
      ): Promise<{ pid: number; id: string; label: number }> => {
        const result = await terminalFixtureCall(
          tools,
          "harmony_exec_command",
          "start",
          {
            command: 'printf %s "$$" > ' + marker + "; exec sleep 15",
            background: true,
            timeoutMs: 12000,
          },
          operator,
        );
        const job = checked(Job, result.details);
        return {
          pid: await pidFrom(marker),
          id: job.session_id,
          label: job.background_job,
        };
      };
      const input = (id: string) =>
        terminalFixtureCall(
          tools,
          "harmony_write_stdin",
          "observe",
          { sessionId: id },
          operator,
        );

      const native = ctx.model;
      const model = ctx.modelRegistry.find(
        "terminal-lifecycle-fixture",
        "override",
      );
      assert.equal(native?.id, "native");
      assert.ok(model && stop && complete);
      const generation = generationRecovery(pi);
      generation.record(native, model, pi.getThinkingLevel());
      assert.equal(await setTemporaryModel(pi, ctx, model), true);
      const job = await exec("parked.pid");
      await generation.restore(ctx);
      assert.equal(ctx.model?.id, "native");
      assert.ok(alive(job.pid));
      await assert.rejects(
        input(job.id),
        /reserved for the previously approved model/,
      );
      assert.ok(
        alive(job.pid),
        "refusing output to another model must not cancel the parked job",
      );
      await assert.rejects(
        exec("foreign.pid"),
        /reserved for the previously approved model/,
      );
      assert.ok(alive(job.pid));
      await stop(`terminal stop ${job.label}`, commandContext);
      await stopped(job.pid);

      assert.equal(await setTemporaryModel(pi, ctx, model), true);
      const manual = await exec("manual.pid");
      assert.ok(native);
      assert.equal(await pi.setModel(native), true);
      await stopped(manual.pid);

      const revoked = await exec("revoked.pid");
      process.env.HARMONY_PERMISSION_RULES =
        '{"rules":[{"action":"terminal.exec","resource":"*","effect":"deny"}]}';
      await stopped(revoked.pid);
      await assert.rejects(input(revoked.id), /cannot be resumed/);

      process.env.HARMONY_PERMISSION_RULES =
        '{"rules":[{"action":"terminal.cancel","resource":"*","effect":"ask"},{"action":"terminal.observe","resource":"*","effect":"deny"}]}';
      const noObservation = await exec("unobserved.pid");
      assert.equal(await complete("terminal stop "), null);
      await stop(`terminal stop ${noObservation.label}`, commandContext);
      assert.match(notices.at(-1) ?? "", /requires approval.*No stop was sent/);
      assert.ok(alive(noObservation.pid));
      process.env.HARMONY_PERMISSION_RULES =
        '{"rules":[{"action":"terminal.exec","resource":"*","effect":"deny"}]}';
      await stopped(noObservation.pid);

      delete process.env.HARMONY_PERMISSION_RULES;
      const foreground = terminalFixtureCall(
        tools,
        "harmony_exec_command",
        "foreground",
        {
          command: 'printf %s "$$" > foreground.pid; exec sleep 15',
          waitMs: 4000,
          timeoutMs: 12000,
        },
        operator,
      );
      const rejected = assert.rejects(foreground, /terminal policy changed/);
      const foregroundPid = await pidFrom("foreground.pid");
      process.env.HARMONY_PERMISSION_RULES =
        '{"rules":[{"action":"terminal.exec","resource":"*","effect":"deny"}]}';
      await rejected;
      await stopped(foregroundPid);
      console.log(
        "Base Pi → Harmony: model parking, revocation and approval reporting",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
