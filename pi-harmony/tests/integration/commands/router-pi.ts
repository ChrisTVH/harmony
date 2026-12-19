import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import harmony from "../../../index.ts";
import {
  harmonyAutocomplete,
  skillsAutocomplete,
} from "../../../src/tui/editor/autocomplete.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
  const names: string[] = [];
  let skillsOptions: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  let commandOptions:
    Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  await harmony({
    ...pi,
    getCommands() {
      return [
        ...pi.getCommands(),
        {
          name: "skill:catalog-docs",
          description: "Original description",
          source: "skill",
          sourceInfo: {
            path: "fixture",
            scope: "project",
            source: "test",
            origin: "top-level",
          },
        },
      ];
    },
    registerCommand(name, command) {
      names.push(name);
      if (name === "harmony") commandOptions = command;
      if (name === "skills") skillsOptions = command;
      pi.registerCommand(name, command);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      assert.deepEqual(names, ["undo", "skills", "goal", "harmony"]);
      assert.ok(skillsOptions?.getArgumentCompletions);
      assert.ok(commandOptions?.getArgumentCompletions);
      const native = new CombinedAutocompleteProvider(
        [
          {
            name: "harmony",
            getArgumentCompletions: commandOptions.getArgumentCompletions,
          },
          {
            name: "skills",
            getArgumentCompletions: skillsOptions.getArgumentCompletions,
          },
          { name: "skill:catalog-docs", description: "Original description" },
        ],
        ctx.cwd,
      );
      const editor = harmonyAutocomplete(skillsAutocomplete(native));
      const options = { signal: new AbortController().signal, force: true };
      assert.ok(editor.shouldTriggerFileCompletion?.(["/harmony "], 0, 9));
      assert.equal(
        editor.shouldTriggerFileCompletion?.(["/model "], 0, 7),
        false,
      );
      const root = await editor.getSuggestions(["/ski"], 0, 4, {
        ...options,
        force: false,
      });
      assert.deepEqual(
        root?.items.map((item) => item.value),
        ["skills"],
      );
      assert.ok(editor.shouldTriggerFileCompletion?.(["/skills "], 0, 8));
      const skillLine = "/skills cat";
      const skills = await editor.getSuggestions(
        [skillLine],
        0,
        skillLine.length,
        options,
      );
      assert.deepEqual(skills?.items, [
        {
          value: "catalog-docs",
          label: "[Project] catalog-docs",
          description: "Original description",
        },
      ]);
      assert.equal(
        await editor.getSuggestions(["/skills cat", "task"], 0, 11, {
          ...options,
          force: false,
        }),
        null,
      );
      const groups = await editor.getSuggestions(["/harmony "], 0, 9, options);
      assert.ok(groups);
      const memory =
        process.platform === "linux" &&
        isAbsolute(process.env.HARMONY_BIN ?? "")
          ? ["memory"]
          : [];
      const sessions = process.platform === "linux" ? ["sessions"] : [];
      assert.deepEqual(
        groups.items.map((item) => item.label).sort(),
        ["permissions", "preferences", ...sessions, "plan", ...memory].sort(),
      );
      if (memory.length) {
        const values = "/harmony memory set language=";
        const matches = await editor.getSuggestions(
          [values],
          0,
          values.length,
          options,
        );
        assert.ok(matches?.items.some((item) => item.label === "language=es"));
      }
      const line = "/harmony plan sh";
      const actions = await editor.getSuggestions(
        [line],
        0,
        line.length,
        options,
      );
      assert.ok(actions?.items[0]);
      const applied = editor.applyCompletion(
        [line],
        0,
        line.length,
        actions.items[0],
        actions.prefix,
      );
      assert.deepEqual(applied.lines, ["/harmony plan show"]);
      const multiline = ["A normal prompt", "/harmony memory set "];
      assert.deepEqual(
        await editor.getSuggestions(multiline, 1, 21, options),
        await native.getSuggestions(multiline, 1, 21, options),
      );
      assert.equal(
        await editor.getSuggestions(["/harmony ", "more text"], 0, 9, {
          ...options,
          force: false,
        }),
        null,
      );

      const notices: string[] = [];
      const operator: ExtensionCommandContext = {
        ...ctx,
        hasUI: true,
        ui: {
          ...ctx.ui,
          notify(text) {
            notices.push(text);
          },
        },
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
          throw new Error("Unexpected branch change.");
        },
        async switchSession() {
          throw new Error("Unexpected session switch.");
        },
        async reload() {
          throw new Error("Unexpected reload.");
        },
      };
      await commandOptions.handler("goal new", operator);
      assert.equal(notices.at(-1), "This Harmony command moved. Use /goal.");
      await commandOptions.handler("sessions restore fixture", operator);
      assert.equal(
        notices.at(-1),
        "This Harmony command moved. Use /session restore.",
      );
      await commandOptions.handler("plan show\nterminal stop 2", operator);
      assert.match(notices.at(-1) ?? "", /Use a single Harmony command/);
      await commandOptions.handler("plan show 2", operator);
      assert.equal(notices.at(-1), "Usage: /harmony plan show");
      await commandOptions.handler("plan show", operator);
      assert.equal(notices.at(-1), "No plan for this branch.");
      console.log("Base Pi → Harmony: operator commands and editor completion");
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
