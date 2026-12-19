import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const ProviderRequest = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});

for (const pilot of [false, true])
  test.skipIf(!piCli || process.platform !== "linux")(
    pilot
      ? "external directory pilot remembers only the directory and invalidates replaced roots"
      : "declared skill and external directory policy enforce review, scope and recipient",
    async () => {
      assert.ok(piCli);
      const dir = await mkdtemp(join(tmpdir(), "harmony-authority-"));
      const home = join(dir, "home");
      const cwd = join(dir, "project");
      const external = join(dir, "references");
      const sessions = join(dir, "sessions");
      const skillDir = join(home, ".pi/harmony/agents/skills/readable");
      const legacySkillDir = join(home, ".pi/harmony/skills/legacy-only");
      await Promise.all([
        mkdir(cwd),
        mkdir(external),
        mkdir(sessions),
        mkdir(skillDir, { recursive: true }),
        mkdir(legacySkillDir, { recursive: true }),
      ]);
      await writeFile(
        join(legacySkillDir, "SKILL.md"),
        "LEGACY-SKILL-NOT-DISCLOSED",
      );
      for (const [root, name] of [
        [home, "native-user-skill"],
        [cwd, "native-project-skill"],
      ] as const) {
        const skill = join(root, ".agents", "skills", name);
        await mkdir(skill, { recursive: true });
        await writeFile(
          join(skill, "SKILL.md"),
          `---\nname: ${name}\ndescription: Native discovery fixture\n---\nNative skill body.\n`,
        );
      }
      const skillText = "APPROVED-SKILL-FIXTURE";
      const updatedSkill = "UPDATED-SKILL-FIXTURE";
      const changedSkill = "EDITED-AFTER-SKILL-APPROVAL";
      const externalText = "APPROVED-EXTERNAL-FIXTURE";
      await writeFile(join(skillDir, "SKILL.md"), skillText);
      await writeFile(join(external, "note.txt"), externalText);
      await writeFile(join(external, "changed.txt"), "before-review");
      await writeFile(
        join(external, "denied.txt"),
        "DENIED-TEXT-NOT-DISCLOSED",
      );
      await writeFile(join(external, "first.txt"), "PILOT-FIRST");
      await writeFile(join(external, "second.txt"), "PILOT-SECOND");
      await writeFile(join(external, "vanish.txt"), "PILOT-VANISH");
      await symlink(join(external, "note.txt"), join(external, "linked.txt"));
      const cases = [
        {
          name: "harmony_skill",
          args: { id: "denied" },
          result: /blocked by the local permission policy/,
        },
        {
          name: "harmony_skill",
          args: { id: "legacy-only" },
          result: /ENOENT/,
        },
        {
          name: "harmony_skill",
          args: { id: "readable" },
          result: /APPROVED-SKILL-FIXTURE/,
        },
        {
          name: "harmony_skill",
          args: { id: "readable" },
          result: /UPDATED-SKILL-FIXTURE/,
        },
        {
          name: "harmony_skill",
          args: { id: "readable" },
          result: /reviewed source was not retained/,
        },
        {
          name: "harmony_read_external",
          args: { path: "denied.txt" },
          result: /permission_denied/,
        },
        {
          name: "harmony_read_external",
          args: { path: "linked.txt" },
          result: /external_scope/,
        },
        {
          name: "harmony_read_external",
          args: { path: "./denied.txt" },
          result: /external_scope/,
        },
        {
          name: "harmony_read_external",
          args: { path: "changed.txt" },
          result: /external_changed/,
        },
        {
          name: "harmony_read_external",
          args: { path: "note.txt" },
          result: /APPROVED-EXTERNAL-FIXTURE/,
        },
        {
          name: "harmony_read_external",
          args: { path: "note.txt" },
          result: /APPROVED-EXTERNAL-FIXTURE/,
        },
        {
          name: "harmony_read_external",
          args: { path: "note.txt" },
          result: /reviewed source was not retained/,
        },
        ...(pilot
          ? [
              {
                name: "harmony_read_external",
                args: { path: "first.txt" },
                result: /PILOT-FIRST/,
              },
              {
                name: "harmony_read_external",
                args: { path: "denied.txt" },
                result: /permission_denied/,
              },
              {
                name: "harmony_read_external",
                args: { path: "vanish.txt" },
                result: /reviewed source was not retained/,
              },
              {
                name: "harmony_read_external",
                args: { path: "second.txt" },
                result: /PILOT-SECOND/,
              },
              {
                name: "harmony_read_external",
                args: { path: "third.txt" },
                result: /PILOT-THIRD/,
              },
            ]
          : []),
      ];
      let turn = 0;
      let failure: unknown;
      const provider = createServer(async (request, response) => {
        try {
          const body = checked(
            ProviderRequest,
            JSON.parse(
              Buffer.concat(await Array.fromAsync(request)).toString("utf8"),
            ),
          );
          assert.deepEqual(
            body.tools?.map((tool) => tool.function.name).sort(),
            ["harmony_read_external", "harmony_skill"],
          );
          const i = turn++;
          if (i === 0) {
            assert.match(
              JSON.stringify(body.messages.at(-1)),
              /Native skill body.*Verify model-facing source controls/,
            );
          }
          if (i === cases.length + 1) {
            assert.match(
              JSON.stringify(body.messages.at(-1)),
              /Load the Harmony skill.*readable.*with harmony_skill/,
            );
            assert.doesNotMatch(
              JSON.stringify(body.messages.at(-1)),
              /EDITED-AFTER-SKILL-APPROVAL/,
            );
          }
          const last = cases[i - 1];
          if (last)
            assert.match(JSON.stringify(body.messages.at(-1)), last.result);
          if (i === 3)
            await writeFile(join(skillDir, "SKILL.md"), updatedSkill);
          assert.doesNotMatch(
            JSON.stringify(body.messages),
            /EDITED-AFTER-SKILL-APPROVAL|LEGACY-SKILL-NOT-DISCLOSED|harmony-instructions-reloaded/,
          );
          assert.doesNotMatch(
            JSON.stringify(body.messages.slice(0, -1)),
            /APPROVED-SKILL-FIXTURE|UPDATED-SKILL-FIXTURE|APPROVED-EXTERNAL-FIXTURE|DENIED-TEXT-NOT-DISCLOSED|PILOT-(FIRST|SECOND|THIRD|VANISH)/,
          );
          const frame = (delta: object, reason: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: body.model,
              choices: [{ index: 0, delta, finish_reason: reason }],
            }) +
            "\n\n";
          const next = cases[i];
          if (
            next?.args &&
            "path" in next.args &&
            next.args.path === "third.txt"
          ) {
            await rename(external, join(dir, "old-references"));
            await mkdir(external);
            await writeFile(join(external, "third.txt"), "PILOT-THIRD");
          }
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.end(
            (next
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-" + i,
                        type: "function",
                        function: {
                          name: next.name,
                          arguments: JSON.stringify(next.args),
                        },
                      },
                    ],
                  },
                  null,
                ) + frame({}, "tool_calls")
              : frame({ role: "assistant", content: "Verified." }, "stop")) +
              "data: [DONE]\n\n",
          );
        } catch (error) {
          failure ??= error;
          response.writeHead(500).end();
        }
      });
      try {
        await new Promise<void>((resolve) =>
          provider.listen(0, "127.0.0.1", resolve),
        );
        const address = provider.address();
        assert.ok(address && typeof address === "object");
        const rules = [
          { action: "skill", resource: "readable", effect: "ask" },
          { action: "skill", resource: "legacy-only", effect: "allow" },
          { action: "external_directory", resource: external, effect: "allow" },
          { action: "read", resource: external, effect: "allow" },
          { action: "read", resource: external + "/*", effect: "allow" },
          {
            action: "read",
            resource: join(external, "denied.txt"),
            effect: "deny",
          },
        ];
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--approve",
            "--no-context-files",
            "--no-prompt-templates",
            "--session-dir",
            sessions,
            "-e",
            fileURLToPath(new URL("./sources-pi.ts", import.meta.url)),
            "--provider",
            "authority-fixture",
            "--model",
            "local",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              PATH: process.env.PATH,
              HOME: home,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: harmonyBin,
              HARMONY_READ_ROOT: cwd,
              HARMONY_EXTERNAL_READ_ROOT: external,
              HARMONY_SKILLS_ENABLED: "1",
              HARMONY_EXTERNAL_DIRECTORY_PILOT: pilot ? "1" : undefined,
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "authority",
                profiles: { authority: rules },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 28_000);
        const lines = createInterface({ input: child.stdout });
        const send = (event: object): void => {
          child.stdin.write(JSON.stringify(event) + "\n");
        };
        let approvals = 0;
        let finished = false;
        let reloads = 0;
        try {
          send({ type: "get_commands", id: "native-skills" });
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "response" && event.id === "native-skills") {
              assert.equal(event.success, true);
              assert.match(
                line,
                /"name":"skill:native-user-skill","description":"Native discovery fixture"/,
              );
              assert.match(line, /"name":"skills"/);
              assert.match(line, /"name":"skill:native-project-skill"/);
              assert.doesNotMatch(
                line,
                /"name":"skill:(readable|legacy-only)"|Native skill body/,
              );
              send({
                type: "prompt",
                message:
                  "/skills native-user-skill Verify model-facing source controls.",
              });
            }
            if (
              event?.type === "entry_appended" &&
              line.includes('"customType":"harmony-instructions-reloaded"')
            ) {
              assert.match(line, /"layers":\["skill"\]/u);
              assert.doesNotMatch(line, /SKILL-FIXTURE|EDITED-AFTER/u);
              reloads++;
            }
            if (event?.type === "agent_settled") {
              if (turn === cases.length + 1) {
                send({ type: "prompt", message: "/skills harmony:readable" });
                continue;
              }
              finished = true;
              break;
            }
            if (
              event?.type !== "extension_ui_request" ||
              event.method !== "select" ||
              !event.id
            )
              continue;
            const choices = event.options ?? [];
            const remember =
              "Read once and remember this directory for this session";
            const choice = choices.includes("Next page")
              ? "Next page"
              : approvals === 4 &&
                  choices.includes("Always allow this exact scope")
                ? "Always allow this exact scope"
                : pilot && approvals === 5 && choices.includes(remember)
                  ? remember
                  : choices.find(
                      (label) =>
                        label === "Read this file once" ||
                        label === "Load skill once",
                    );
            assert.ok(
              choice === "Next page" ||
                choice === "Load skill once" ||
                choice === "Read this file once" ||
                choice === "Always allow this exact scope" ||
                choice === remember,
            );
            if (pilot && choice !== "Next page") {
              if (approvals === 5) assert.equal(choice, remember);
              if (approvals === 6 || approvals === 7)
                assert.ok(
                  !choices.includes(remember),
                  "The directory should be remembered, not the next file",
                );
              if (approvals === 8)
                assert.ok(
                  choices.includes(remember),
                  "Replacing the root must discard remembered consent",
                );
            }
            if (choice !== "Next page") {
              approvals++;
              if (approvals === 3)
                await writeFile(join(skillDir, "SKILL.md"), changedSkill);
              if (approvals === 4)
                await writeFile(
                  join(external, "changed.txt"),
                  "replaced after review",
                );
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value: choice,
            });
          }
          if (failure) throw failure;
          assert.ok(finished);
          assert.equal(turn, cases.length + 2);
          assert.equal(approvals, pilot ? 9 : 5);
          assert.equal(reloads, 1);
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1500);
          try {
            await closed;
          } finally {
            clearTimeout(stop);
          }
        }
        const journal = (await readdir(sessions)).find((name) =>
          name.endsWith(".jsonl"),
        );
        assert.ok(journal);
        assert.doesNotMatch(
          await readFile(join(sessions, journal), "utf8"),
          /APPROVED-SKILL-FIXTURE|UPDATED-SKILL-FIXTURE|APPROVED-EXTERNAL-FIXTURE|DENIED-TEXT-NOT-DISCLOSED|PILOT-(FIRST|SECOND|THIRD|VANISH)/,
        );
      } finally {
        provider.closeAllConnections();
        provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    35_000,
  );

test.skipIf(process.platform !== "linux")(
  "Skills command completions filter Harmony and native origins by prefix",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-skill-completions-"));
    try {
      for (const name of ["alpha", "beta"]) {
        const dir = join(home, ".pi", "harmony", "agents", "skills", name);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "SKILL.md"),
          `---\ndescription: Fixture ${name}\n---\nLocal skill instructions.\n`,
        );
      }
      // Start Bun with the fixture HOME; os.homedir() need not reread process.env.
      const command = new URL("../../../src/skills/command.ts", import.meta.url)
        .href;
      const script = `
			import assert from "node:assert/strict";
			import { registerSkillCommand } from ${JSON.stringify(command)};
			let registration;
			registerSkillCommand({
				on() {},
				getAllTools: () => [{ name: "harmony_skill" }],
				getCommands: () => [
					{ name: "skill:alpha-native", source: "skill", sourceInfo: { scope: "project" } },
					{ name: "skill:harmony:alpha", source: "skill", sourceInfo: { scope: "user" } },
				],
				registerCommand(name, command) { assert.equal(name, "skills"); registration = command; },
			});
			const complete = registration.getArgumentCompletions;
			assert.deepEqual((await complete("harmony:AL"))?.map(({ value, description }) => [value, description]), [
				["harmony:alpha", "Fixture alpha"],
			]);
			assert.deepEqual((await complete("alpha"))?.map(({ value }) => value), ["harmony:alpha", "alpha-native"]);
			assert.deepEqual((await complete("pi:"))?.map(({ value }) => value), ["pi:harmony:alpha"]);
			assert.equal(await complete("harmony:missing"), null);
		`;
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: { HOME: home, PATH: process.env.PATH, PI_OFFLINE: "1" },
        stdout: "ignore",
        stderr: "pipe",
      });
      const [code, diagnostic] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      assert.equal(code, 0, diagnostic);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  10_000,
);
