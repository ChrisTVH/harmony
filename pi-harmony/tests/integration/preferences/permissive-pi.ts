import assert from "node:assert/strict";
import { access, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import harmony from "../../../index.ts";
import { automaticReview } from "../../../src/permissions/policy.ts";
import { permissive } from "../../../src/preferences/operator.ts";
import {
  captureTool,
  fixtureModel,
  registeredTool,
  terminalFixtureCall,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
  const tools = new Map<string, FixtureTool>();
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  // Register the real session-start profile guard before the fixture exercises it.
  await harmony({
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
    },
    registerCommand(name, definition) {
      if (name === "harmony") command = definition;
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    try {
      assert.ok(command);
      assert.ok(permissive(ctx));
      const directory = join(homedir(), ".pi", "harmony");
      const preferencesPath = join(directory, "preferences.toml");
      const generated = await readFile(preferencesPath, "utf8");
      assert.match(generated, /# Harmony operator preferences/);
      assert.match(generated, /mode = "permissive"/);
      assert.match(generated, /\[tools\.terminal\]/);
      assert.equal((await stat(preferencesPath)).mode & 0o777, 0o600);
      await assert.rejects(access(join(directory, "storage")), {
        code: "ENOENT",
      });
      const reviews: string[] = [];
      const choices: string[][] = [];
      const notifications: string[] = [];
      let respond: "approve" | "save" | "cancel" = "approve";
      let abortedTurn = false;
      const operator = toolContext(ctx, {
        hasUI: true,
        model: fixtureModel("permissive-fixture", ["text"]),
        abort() {
          abortedTurn = true;
        },
        ui: {
          ...ctx.ui,
          notify(text) {
            notifications.push(text);
          },
          async select(title, options) {
            reviews.push(title);
            choices.push(options);
            if (respond === "cancel") return "Cancel";
            return (
              options.find((value) => value.startsWith("Next page")) ??
              (respond === "save"
                ? options.find((value) => value.startsWith("Always allow"))
                : undefined) ??
              options.at(-1)
            );
          },
        },
      });
      const run = (name: string, params: object) =>
        registeredTool(tools, name).execute(
          "permissive-test",
          params,
          undefined,
          undefined,
          operator,
        );
      await run("harmony_read", { path: "optional.txt" });
      await run("harmony_ls", { path: "review-list" });
      await run("harmony_apply_patch", {
        patchText:
          "*** Begin Patch\n*** Add File: applied.txt\n+fixture\n*** End Patch",
      });
      assert.equal(
        await readFile(join(ctx.cwd, "applied.txt"), "utf8"),
        "fixture\n",
      );
      const absoluteFile = join(ctx.cwd, "applied.txt");
      const absoluteRead = await run("harmony_read", {
        path: absoluteFile,
        limit: 1,
      });
      assert.match(JSON.stringify(absoluteRead.content), /fixture/);
      assert.match(
        JSON.stringify(await run("harmony_ls", { path: ctx.cwd })),
        /applied.txt/,
      );
      assert.match(
        JSON.stringify(
          await run("harmony_find", { path: ctx.cwd, pattern: "applied.txt" }),
        ),
        /applied.txt/,
      );
      assert.match(
        JSON.stringify(
          await run("harmony_grep", {
            path: absoluteFile,
            pattern: "fixture",
            literal: true,
          }),
        ),
        /applied.txt/,
      );
      const outside = join(dirname(ctx.cwd), "external");
      for (const tool of ["harmony_find", "harmony_grep"]) {
        await assert.rejects(
          run(tool, { path: outside, pattern: "*" }),
          /exact review with harmony_read/,
        );
      }
      await assert.rejects(
        run("harmony_ls", { path: outside }),
        /exact review with harmony_read/,
      );
      await assert.rejects(
        run("harmony_ls", { path: ctx.cwd + "/../project" }),
        /active working directory/,
      );
      await assert.rejects(
        run("harmony_find", { path: "review-list", pattern: "*.txt" }),
        /use harmony_ls for a directory page/,
      );
      await terminalFixtureCall(
        tools,
        "harmony_exec_command",
        "safe-terminal",
        { command: "printf safe-fixture", waitMs: 500 },
        operator,
      );
      assert.deepEqual(reviews, []);
      const rootListing = await run("harmony_ls", { path: "." });
      assert.doesNotMatch(JSON.stringify(rootListing), /"name":"\.harmony"/);
      await assert.rejects(run("harmony_ls", { path: ".harmony" }));
      await assert.rejects(
        run("harmony_read", { path: ".harmony/.gitignore" }),
      );
      await assert.rejects(
        run("harmony_apply_patch", {
          patchText:
            "*** Begin Patch\n*** Update File: .harmony/.gitignore\n@@\n-/*\n+fixture\n*** End Patch",
        }),
      );
      assert.equal(
        await readFile(join(ctx.cwd, ".harmony", ".gitignore"), "utf8"),
        "/*\n",
      );
      assert.deepEqual(
        reviews,
        [],
        "a reserved path is denied rather than sent for approval",
      );
      assert.equal(
        await automaticReview(operator, "web.fetch", ["https://example.com/"]),
        true,
      );
      assert.equal(
        await automaticReview(operator, "web.fetch", [
          "https://managed.example/",
        ]),
        false,
      );
      assert.equal(
        await automaticReview(operator, "web.fetch", [
          "https://denied.example/",
        ]),
        false,
      );

      respond = "cancel";
      await assert.rejects(
        run("harmony_read", { path: "managed.txt" }),
        /declined/,
      );
      const startManaged = choices.length;
      respond = "approve";
      await run("harmony_read", { path: "managed-dir/within.txt" });
      await run("harmony_ls", { path: "managed-dir" });
      assert.ok(
        choices
          .slice(startManaged)
          .some((page) => page.includes("Read this file once")),
      );
      assert.ok(
        choices
          .slice(startManaged)
          .some((page) => page.includes("List this page once")),
      );
      assert.ok(
        choices
          .slice(startManaged)
          .every((page) => !page.includes("Always allow this exact scope")),
      );
      respond = "cancel";
      await assert.rejects(
        run("harmony_read_external", { path: ".env" }),
        /external_scope/,
      );
      await assert.rejects(
        run("harmony_read_external", { path: "first.txt" }),
        /declined/,
      );
      respond = "save";
      await run("harmony_read_external", { path: "first.txt" });
      const saved = reviews.length;
      await run("harmony_read_external", { path: "first.txt" });
      assert.equal(reviews.length, saved);
      respond = "cancel";
      await assert.rejects(
        run("harmony_read_external", { path: "second.txt" }),
        /declined/,
      );

      const commandCtx = operator as unknown as ExtensionCommandContext;
      const patch = registeredTool(tools, "harmony_apply_patch");
      await assert.rejects(
        patch.execute(
          "withdrawn-approval",
          {
            patchText:
              "*** Begin Patch\n*** Add File: withdrawn.txt\n+fixture\n*** End Patch",
          },
          undefined,
          (update) => {
            if (
              update.content[0]?.type === "text" &&
              update.content[0].text.startsWith("Applying")
            ) {
              void command?.handler("preferences mode strict", commandCtx);
            }
          },
          operator,
        ),
        /Automatic patch approval changed/,
      );
      await assert.rejects(access(join(ctx.cwd, "withdrawn.txt")), {
        code: "ENOENT",
      });
      await command.handler("preferences mode strict", commandCtx);
      assert.ok(!permissive(operator));
      respond = "cancel";
      await assert.rejects(
        run("harmony_ls", { path: join(ctx.cwd, "review-list") }),
        /operator cancelled.*No entries were shared/,
      );
      assert.equal(
        abortedTurn,
        false,
        "a refused listing should report a reason to the agent",
      );
      assert.equal(await readFile(preferencesPath, "utf8"), generated);
      await command.handler("preferences mode inherit", commandCtx);
      assert.ok(permissive(operator));

      await writeFile(
        preferencesPath,
        "version = 1\n[approvals.review]\nread = true\n[[projects]]\nroot = " +
          JSON.stringify(ctx.cwd) +
          '\nmode = "strict"\n[projects.review]\nweb = true\n',
      );
      await command.handler("preferences validate", commandCtx);
      assert.match(
        notifications.at(-1) ?? "",
        /Preferences are valid\. Configured mode: strict .*matched .*Not applied\./,
      );
      assert.ok(permissive(operator), "validate must not apply changes");
      await command.handler("preferences reload", commandCtx);
      assert.ok(
        !permissive(operator),
        "a trusted matching project profile is applied",
      );
      await command.handler("preferences mode permissive", commandCtx);
      assert.ok(permissive(operator));
      assert.ok(
        !permissive(operator, "read"),
        "project settings cannot relax a global exception",
      );
      assert.ok(
        !permissive(operator, "web"),
        "session mode does not remove project exceptions",
      );
      await command.handler("preferences mode inherit", commandCtx);

      const alias = join(dirname(ctx.cwd), "project-alias");
      await symlink(ctx.cwd, alias);
      await writeFile(
        preferencesPath,
        "version = 1\n[[projects]]\nroot = " +
          JSON.stringify(alias) +
          '\nmode = "strict"\n',
      );
      await command.handler("preferences validate", commandCtx);
      assert.match(
        notifications.at(-1) ?? "",
        /preferences\.toml \(projects\).*canonical/,
      );
      await command.handler("preferences reload", commandCtx);
      await command.handler("preferences mode permissive", commandCtx);
      assert.ok(!permissive(operator), "a noncanonical profile fails closed");

      await writeFile(
        preferencesPath,
        "version = 1\n[tools.read]\ndefault_lines = 0\n",
      );
      await command.handler("preferences validate", commandCtx);
      assert.match(
        notifications.at(-1) ?? "",
        /preferences\.toml .*tools\.read\.default_lines/,
      );
      await command.handler("preferences reload", commandCtx);
      await command.handler("preferences mode permissive", commandCtx);
      assert.ok(
        !permissive(operator),
        "an invalid file cannot be overridden by a session command",
      );
      await writeFile(
        preferencesPath,
        'version = 1\n[approvals]\nmode = "strict"\n',
      );
      await command.handler(
        "preferences reload",
        operator as unknown as ExtensionCommandContext,
      );
      assert.ok(!permissive(operator));
      await assert.rejects(
        run("harmony_read", { path: "optional.txt" }),
        /declined/,
      );
      await assert.rejects(
        run("harmony_read_external", { path: "first.txt" }),
        /declined/,
      );
      console.log(
        "Permissive workspace operations, managed reviews, exact external grants and strict fallback verified",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
