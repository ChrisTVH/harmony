import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { piCli, harmonyBin } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi sends scoped primary guidance once and reloads it between model requests",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-guidance-wire-"));
    const directory = join(home, ".pi", "harmony", "agents", "system");
    const cwd = join(home, "project");
    let seen = 0;
    let failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        const body = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const run = seen++;
        const shared =
          run === 0 ? "SHARED-GUIDANCE-FIXTURE" : "UPDATED-SHARED-GUIDANCE";
        assert.equal(body.split(shared).length - 1, 1);
        assert.match(body, /PROJECT-GUIDANCE-FIXTURE/);
        assert.doesNotMatch(
          body,
          /SECONDARY-GUIDANCE-FIXTURE|LEGACY-GUIDANCE-FIXTURE|PRIVATE-GOAL-FIXTURE|harmony-instructions-reloaded|Harmony reloaded instructions/,
        );
        const prior = "PRIMARY-GUIDANCE-ONE";
        const current = "PRIMARY-GUIDANCE-TWO";
        assert.ok(
          body.indexOf(shared) < body.indexOf(run === 0 ? prior : current),
        );
        assert.match(
          body,
          run === 0 ? /PRIMARY-GUIDANCE-ONE/ : /PRIMARY-GUIDANCE-TWO/,
        );
        if (run > 0)
          assert.doesNotMatch(
            body,
            /PRIMARY-GUIDANCE-ONE|SHARED-GUIDANCE-FIXTURE/,
          );
        if (run === 0) {
          await writeFile(
            join(directory, "primary-behavior.md"),
            "PRIMARY-GUIDANCE-TWO",
          );
          await writeFile(
            join(directory, "AGENTS.md"),
            "UPDATED-SHARED-GUIDANCE",
          );
        }
        const event = (delta: object, reason: string | null): string =>
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            model: "fixture",
            created: 1,
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const delta =
          run < 2
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "guide-next-" + run,
                    type: "function",
                    function: { name: "fixture_step", arguments: "{}" },
                  },
                ],
              }
            : { role: "assistant", content: "Verified" };
        res.end(
          event(delta, null) +
            event({}, run < 2 ? "tool_calls" : "stop") +
            "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(400).end();
      }
    });
    try {
      await mkdir(directory, { recursive: true });
      await mkdir(cwd);
      await writeFile(
        join(directory, "AGENTS.md"),
        "SHARED-GUIDANCE-FIXTURE\n",
      );
      await writeFile(
        join(directory, "primary-behavior.md"),
        "PRIMARY-GUIDANCE-ONE",
      );
      await writeFile(
        join(directory, "secondary-behavior.md"),
        "SECONDARY-GUIDANCE-FIXTURE",
      );
      await writeFile(
        join(home, ".pi", "harmony", "goals.json"),
        "PRIVATE-GOAL-FIXTURE",
      );
      await writeFile(
        join(home, ".pi", "harmony", "AGENTS.md"),
        "LEGACY-GUIDANCE-FIXTURE",
      );
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const child = spawn(
        process.execPath,
        [
          piCli,
          "--mode",
          "rpc",
          "--no-session",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--provider",
          "guidance-fixture",
          "--model",
          "fixture",
          "-e",
          fileURLToPath(new URL("./guidance-pi.ts", import.meta.url)),
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "dumb",
            PI_OFFLINE: "1",
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
          },
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const prompt = (id: string) =>
        child.stdin.write(
          JSON.stringify({
            type: "prompt",
            id,
            message: "Use only the fixture.",
          }) + "\n",
        );
      let settled = false;
      let notices = 0;
      try {
        prompt("first");
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (
            event?.type === "entry_appended" &&
            line.includes('"customType":"harmony-instructions-reloaded"')
          ) {
            assert.match(
              line,
              /"layers":\["global guidance","primary behavior"\]/u,
            );
            assert.doesNotMatch(line, /PRIMARY-GUIDANCE-/u);
            notices++;
          }
          if (event?.type !== "agent_settled") continue;
          if (failure) throw failure;
          settled = true;
          break;
        }
        assert.ok(settled);
        assert.equal(seen, 3);
        assert.equal(notices, 1);
      } finally {
        clearTimeout(watchdog);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 2000);
        await closed;
        clearTimeout(stop);
      }
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi reloads the selected primary without attaching another agent to its history",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-primary-hot-"));
    const agents = join(home, ".pi", "harmony", "agents");
    const cwd = join(home, "project");
    const sessions = join(home, "sessions");
    let expected: string | undefined;
    let previous: string | undefined;
    let seen = 0;
    let failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        seen++;
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        assert.ok(
          expected && raw.includes(expected),
          "Only an authorized primary may reach the provider.",
        );
        assert.equal(raw.split("Shared Agent Instructions").length - 1, 1);
        assert.equal(raw.split("Keep replies short").length - 1, 1);
        assert.doesNotMatch(raw, /the finding or result the primary needs/u);
        if (previous)
          assert.ok(
            !raw.includes(previous),
            "Old primary instructions must not be sent.",
          );
        const frame = (delta: object, finish_reason: string | null): string =>
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            model: "fixture",
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          frame({ role: "assistant", content: "Verified" }, null) +
            frame({}, "stop") +
            "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(400).end();
      }
    });
    const agent = (
      body: string,
      role = "primary",
      permission = "operator",
    ): string =>
      `---\nrole: ${role}\nname: Fixture primary\ndescription: Coordinate a fixture.\npermission_profile: ${permission}\n---\n${body}\n`;
    try {
      await mkdir(agents, { recursive: true });
      await Promise.all([mkdir(cwd), mkdir(sessions)]);
      await writeFile(join(agents, "build.md"), agent("PRIMARY-BODY-ONE"));
      await writeFile(join(agents, "review.md"), agent("REVIEW-PRIMARY-BODY"));
      await writeFile(
        join(agents, "worker.md"),
        agent("SECONDARY-BODY", "secondary"),
      );
      await writeFile(
        join(agents, "wrong.md"),
        agent("WRONG-PROFILE-BODY", "primary", "other"),
      );
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      async function launch(
        id: string,
        args: string[],
        sameSession = false,
        forced = false,
      ): Promise<void> {
        assert.ok(piCli && address && typeof address !== "string");
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            ...args,
            "--no-extensions",
            "--no-builtin-tools",
            "--no-mcp",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--provider",
            "guidance-fixture",
            "--model",
            "fixture",
            "-e",
            fileURLToPath(new URL("./guidance-pi.ts", import.meta.url)),
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              HOME: home,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: harmonyBin,
              HARMONY_PRIMARY_AGENT: id,
              HARMONY_FIXTURE_FORCE_PROMPT: forced ? "1" : undefined,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "operator",
                profiles: { operator: [] },
              }),
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
        const lines = createInterface({ input: child.stdout });
        const send = () =>
          child.stdin.write(
            JSON.stringify({
              type: "prompt",
              message: "A synthetic operator turn.",
            }) + "\n",
          );
        try {
          let settled = 0;
          send();
          for await (const line of lines) {
            if (parseRpcEvent(line)?.type !== "agent_settled") continue;
            settled++;
            if (!sameSession || settled === 2) break;
            await writeFile(
              join(agents, "build.md"),
              agent("PRIMARY-BODY-TWO"),
            );
            previous = expected;
            expected = "PRIMARY-BODY-TWO";
            send();
          }
          if (failure) throw failure;
          assert.equal(settled, sameSession ? 2 : 1);
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
      }
      expected = "PRIMARY-BODY-ONE";
      await launch("build", ["--session-dir", sessions], true);
      assert.equal(seen, 2);
      const saved = (await readdir(sessions)).find((file) =>
        file.endsWith(".jsonl"),
      );
      assert.ok(saved);
      expected = undefined;
      await launch("review", ["--session", join(sessions, saved)]);
      for (const id of ["worker", "wrong"]) await launch(id, ["--no-session"]);
      await launch("review", ["--no-session"], false, true);
      assert.equal(seen, 2);
      expected = "REVIEW-PRIMARY-BODY";
      await launch("review", ["--no-session"]);
      assert.equal(seen, 3);
      const behavior = join(agents, "system", "primary-behavior.md");
      await mkdir(join(agents, "system"));
      await writeFile(behavior, Buffer.from([0xff]));
      expected = undefined;
      await launch("review", ["--no-session"]);
      assert.equal(
        seen,
        3,
        "Invalid prompt guidance must stop the selected primary before contacting the provider.",
      );
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  65_000,
);
