import assert from "node:assert/strict";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { access, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  captureTool,
  checked,
  fixtureModel,
  registeredTool,
  terminalFixtureCall,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";
import {
  instructionReloads,
  skillReloads,
  type ReloadLayer,
} from "../../../src/agents/primary/reload-notice.ts";
import harmony from "../../../index.ts";
import {
  decideStanding,
  standingEnabled,
} from "../../../src/permissions/operator.ts";
import {
  approvalPreferences,
  harnessPreferences,
  toolPreferences,
} from "../../../src/preferences/operator.ts";

export default function (pi: ExtensionAPI): void {
  let options: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const tools = new Map<string, FixtureTool>();
  const entries: string[] = [];
  const host: ExtensionAPI = {
    ...pi,
    registerCommand(name, command) {
      if (name === "harmony") options = command;
      pi.registerCommand(name, command);
    },
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
    appendEntry(type, data) {
      entries.push(type);
      pi.appendEntry(type, data);
    },
  };
  harmony(host);
  const instructions = instructionReloads(host);
  const skills = skillReloads(host);
  const revision = (value: string): ReadonlyMap<ReloadLayer, string> =>
    new Map([["global guidance", value]]);

  pi.on("session_start", async (_event, ctx) => {
    try {
      assert.ok(options);
      assert.equal(approvalPreferences(ctx).low_risk.remember_questions, false);
      assert.equal(approvalPreferences(ctx).low_risk.remember_text_reads, true);
      assert.equal(
        approvalPreferences(ctx).moderate_risk.confirm_ssh_listings,
        true,
      );
      assert.equal(
        approvalPreferences(ctx).high_risk.remember_http_credentials,
        false,
      );

      const directory = join(homedir(), ".pi", "harmony");
      const path = join(directory, "preferences.toml");
      const notices: string[] = [];
      const operator: ExtensionCommandContext = {
        ...ctx,
        hasUI: true,
        ui: {
          ...ctx.ui,
          notify(text) {
            notices.push(text);
          },
          async select(_title, choices) {
            assert.deepEqual(choices, ["Cancel", "Continue"]);
            return "Continue";
          },
        },
        getSystemPromptOptions() {
          throw new Error("Unexpected prompt query.");
        },
        async waitForIdle() {
          throw new Error("Unexpected model wait.");
        },
        async newSession() {
          throw new Error("Unexpected session replacement.");
        },
        async fork() {
          throw new Error("Unexpected fork.");
        },
        async navigateTree() {
          throw new Error("Unexpected branch change.");
        },
        async switchSession() {
          throw new Error("Unexpected session switch.");
        },
        async reload() {
          throw new Error("Unexpected extension reload.");
        },
      };
      const fakeGrant = {
        key: "0".repeat(64),
        label: "bounded synthetic grant",
      };
      assert.equal(
        await decideStanding(
          operator,
          "Review",
          "Synthetic request",
          "Continue",
          "remember_questions",
          undefined,
          fakeGrant,
        ),
        "once",
      );
      await options.handler("preferences show", operator);
      assert.ok(notices.at(-1)?.includes("[approvals.high_risk]\n"));
      assert.ok(notices.at(-1)?.includes("[tools.read]\ndefault_lines = 2"));
      assert.ok(
        notices
          .at(-1)
          ?.includes("[harness]\nannounce_instruction_reload = false"),
      );
      assert.ok(notices.at(-1)?.includes("remember_questions = false"));

      assert.equal(toolPreferences(operator).read.default_lines, 2);
      assert.equal(toolPreferences(operator).terminal.foreground_wait_ms, 0);
      assert.equal(
        harnessPreferences(operator).announce_terminal_job_start,
        false,
      );
      const texts = toolContext(operator);
      const read = (limit?: number) =>
        registeredTool(tools, "harmony_read").execute(
          "prefs-read",
          { path: "sample.txt", limit },
          undefined,
          undefined,
          texts,
        );
      assert.deepEqual((await read()).content, [
        {
          type: "text",
          text: "1: first\n2: second\n[Continue reading with offset: 3]",
        },
      ]);
      assert.deepEqual((await read(1)).content, [
        { type: "text", text: "1: first\n[Continue reading with offset: 2]" },
      ]);
      instructions(operator, revision("first"));
      instructions(operator, revision("second"));
      skills(operator, "drafting", "first");
      skills(operator, "drafting", "second");
      assert.equal(
        entries.filter((value) => value === "harmony-instructions-reloaded")
          .length,
        0,
      );

      const reviews: string[] = [];
      const terminal = toolContext(operator, {
        model: fixtureModel("preferences-fixture", ["text"]),
        ui: {
          ...operator.ui,
          async select(title, choices) {
            reviews.push(title);
            return choices.at(-1);
          },
        },
      });
      const beforeJob = notices.length;
      const result = await terminalFixtureCall(
        tools,
        "harmony_exec_command",
        "prefs-terminal",
        { command: "sleep 3", timeoutMs: 4000 },
        terminal,
      );
      const job = checked(
        Type.Object({
          state: Type.Literal("running"),
          background_job: Type.Number(),
        }),
        result.details,
      );
      assert.ok(
        reviews.some((text) => text.includes("Allow this local command?")),
      );
      assert.ok(reviews.some((text) => text.includes("Start in background")));
      assert.ok(
        reviews.some((text) => text.includes("Maximum lifetime: 4000 ms")),
      );
      assert.ok(
        notices.slice(beforeJob).every((text) => !text.includes("is running.")),
      );
      await options.handler("terminal stop " + job.background_job, {
        ...operator,
        model: terminal.model,
      });

      await writeFile(
        path,
        'version = 1\n[approvals.high_risk]\nunknown = "DO-NOT-SHOW"\n',
      );
      await options.handler("preferences reload", operator);
      assert.equal(approvalPreferences(operator).mode, "strict");
      assert.equal(standingEnabled(operator, "remember_text_reads"), false);
      assert.equal(
        approvalPreferences(operator).high_risk.confirm_ssh_commands,
        true,
      );
      assert.equal(toolPreferences(operator).read.default_lines, 2000);
      assert.equal(toolPreferences(operator).terminal.foreground_wait_ms, 5000);
      assert.equal(
        harnessPreferences(operator).announce_instruction_reload,
        true,
      );
      assert.match(notices.at(-1) ?? "", /Approval reuse is disabled/);
      assert.ok(notices.every((notice) => !notice.includes("DO-NOT-SHOW")));

      await writeFile(path, "version = 1\n");
      await options.handler("preferences reload", operator);
      assert.equal(approvalPreferences(operator).mode, "permissive");
      assert.equal(standingEnabled(operator, "remember_questions"), true);
      assert.equal(
        approvalPreferences(operator).high_risk.confirm_ssh_commands,
        false,
      );
      instructions(operator, revision("third"));
      skills(operator, "drafting", "third");
      assert.equal(
        entries.filter((value) => value === "harmony-instructions-reloaded")
          .length,
        2,
      );
      assert.deepEqual((await read()).content, [
        { type: "text", text: "1: first\n2: second\n3: third\n4: fourth" },
      ]);
      await assert.rejects(access(join(directory, "storage")), {
        code: "ENOENT",
      });

      console.log(
        "Pi preferences: grouped settings, tools, harness and strict fallback verified",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
