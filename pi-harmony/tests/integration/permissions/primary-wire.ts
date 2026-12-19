import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import {
  parsePrimaryCatalogue,
  primaryToolAllowed,
} from "../../../src/permissions/primary.ts";

test("the primary catalogue requires question permission and never projects the worker name", () => {
  const permitted = parsePrimaryCatalogue({
    profile: "primary",
    actions: ["question"],
  });
  const denied = parsePrimaryCatalogue({
    profile: "primary",
    actions: ["read"],
  });
  for (const isolated of [false, true]) {
    assert.equal(
      primaryToolAllowed(permitted, "harmony_ask_question", isolated),
      true,
    );
    assert.equal(
      primaryToolAllowed(denied, "harmony_ask_question", isolated),
      false,
    );
    assert.equal(
      primaryToolAllowed(permitted, "ask_operator", isolated),
      false,
    );
  }
});

test("project Knowledge projection keeps the legacy plan permission and worker tools separate", () => {
  const key = "HARMONY_PROJECT_KNOWLEDGE";
  const previous = process.env[key];
  const sessionPlan = parsePrimaryCatalogue({
    profile: "primary",
    actions: ["plan.read"],
  });
  const knowledge = parsePrimaryCatalogue({
    profile: "primary",
    actions: ["knowledge.read"],
  });
  try {
    delete process.env[key];
    assert.equal(primaryToolAllowed(sessionPlan, "harmony_plan", false), true);
    assert.equal(primaryToolAllowed(knowledge, "harmony_plan", false), false);
    process.env[key] = "1";
    assert.equal(primaryToolAllowed(sessionPlan, "harmony_plan", false), false);
    for (const name of [
      "harmony_plan",
      "harmony_notepad",
      "harmony_todo",
      "harmony_knowledge_search",
    ]) {
      assert.equal(primaryToolAllowed(knowledge, name, false), true, name);
    }
    for (const name of ["read_project_knowledge", "write_project_knowledge"]) {
      assert.equal(primaryToolAllowed(knowledge, name, false), false, name);
    }
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

const ModelRequest = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});

test.skipIf(!piCli || process.platform !== "linux")(
  "primary profile projects Pi declarations and enforces each real effect",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-primary-"));
    const home = join(dir, "home");
    const cwd = join(dir, "project");
    const sessions = join(dir, "sessions");
    const failOnceBin = join(dir, "harmony-fixture-launcher");
    const failedProbe = join(dir, "failed-probe");
    await Promise.all([mkdir(home), mkdir(cwd), mkdir(sessions)]);
    await writeFile(
      failOnceBin,
      [
        "#!/bin/sh",
        "IFS= read -r frame || exit 1",
        'case "$frame" in',
        '  *permissions.primary*) if test ! -f "$HARMONY_TEST_FAILED_PROBE"; then touch "$HARMONY_TEST_FAILED_PROBE"; exit 1; fi;;',
        "esac",
        'printf "%s\n" "$frame" | "$HARMONY_TEST_REAL_BIN"',
      ].join("\n"),
      { mode: 0o700 },
    );
    await Promise.all([
      writeFile(join(cwd, "public.txt"), "allowed-fixture-value"),
      writeFile(join(cwd, "private.txt"), "private-fixture-value"),
    ]);
    const cases = [
      {
        tool: "bash",
        args: { command: "printf fixture > unexpected.txt" },
        expected: /not found|outside the active Harmony primary profile/,
      },
      {
        tool: "harmony_read",
        args: { path: "private.txt" },
        expected: /denied by the local policy/,
      },
      {
        tool: "harmony_read",
        args: { path: "public.txt" },
        expected: /allowed-fixture-value/,
      },
      {
        tool: "harmony_plan",
        args: { action: "replace", revision: null, steps: [] },
        expected: /plan operation is denied/,
      },
      { tool: "harmony_plan", args: { action: "list" }, expected: /current/ },
      {
        tool: "harmony_scratch",
        args: {
          action: "write",
          path: "/tmp/harmony/data.txt",
          text: "fixture-scratch-value",
        },
        expected: /written/,
      },
      {
        tool: "harmony_scratch",
        args: { action: "read", path: "/tmp/harmony/data.txt" },
        expected: /fixture-scratch-value/,
      },
      {
        tool: "harmony_scratch",
        args: { action: "read", path: "/tmp/harmony/missing.txt" },
        expected: /Scratch file not found/,
      },
    ];
    let index = 0;
    let failure: unknown;
    let invalid = false;
    let requests = 0;
    const server = createServer(async (req, res) => {
      try {
        requests++;
        assert.ok(
          !invalid,
          "A refused launch must not send context to a provider.",
        );
        const data = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const body = checked(ModelRequest, JSON.parse(data));
        assert.deepEqual(
          (body.tools ?? []).map((tool) => tool.function.name).sort(),
          invalid ? [] : ["harmony_plan", "harmony_read", "harmony_scratch"],
        );
        const previous = cases[index - 1];
        if (previous) {
          const shown = JSON.stringify(body.messages.at(-1));
          assert.match(shown, previous.expected);
          assert.doesNotMatch(shown, /private-fixture-value/);
        }
        const frame = (delta: object, finish_reason: string | null): string =>
          `data: ${JSON.stringify({
            id: "primary",
            object: "chat.completion.chunk",
            created: 1,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`;
        const next = invalid ? undefined : cases[index++];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          (next
            ? frame(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `primary-${index}`,
                      type: "function",
                      function: {
                        name: next.tool,
                        arguments: JSON.stringify(next.args),
                      },
                    },
                  ],
                },
                null,
              ) + frame({}, "tool_calls")
            : frame({ role: "assistant", content: "Verified" }, "stop")) +
            "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(500).end();
      }
    });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const extension = fileURLToPath(
        new URL("./primary-pi.ts", import.meta.url),
      );
      const valid = JSON.stringify({
        profile: "primary",
        profiles: {
          primary: [
            { action: "read", resource: "public.txt", effect: "allow" },
            { action: "plan.read", resource: "branch", effect: "allow" },
          ],
        },
      });
      for (const scenario of [
        "fresh",
        "invalid",
        "different-profile",
        "external-scope",
        "skills-scope",
        "same-profile",
      ] as const) {
        const before = requests;
        invalid = scenario !== "fresh" && scenario !== "same-profile";
        index = 0;
        let sessionArgs: string[];
        if (scenario === "fresh") sessionArgs = ["--session-dir", sessions];
        else if (scenario === "invalid") sessionArgs = ["--no-session"];
        else {
          const saved = (await readdir(sessions)).find((name) =>
            name.endsWith(".jsonl"),
          );
          assert.ok(saved, "Expected the first launch to persist a session");
          sessionArgs = ["--session", join(sessions, saved)];
        }
        const policy =
          scenario === "invalid"
            ? '{"profile":"missing"}'
            : scenario === "different-profile"
              ? '{"profile":"different","profiles":{"different":[]}}'
              : valid;
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            ...sessionArgs,
            "--no-extensions",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "-e",
            extension,
            "--provider",
            "harmony-primary-fixture",
            "--model",
            "local",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              HOME: home,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: scenario === "fresh" ? failOnceBin : harmonyBin,
              HARMONY_EXTERNAL_READ_ROOT:
                scenario === "external-scope" ? home : undefined,
              HARMONY_SKILLS_ENABLED:
                scenario === "skills-scope" ? "1" : undefined,
              HARMONY_TEST_FAILED_PROBE: failedProbe,
              HARMONY_TEST_REAL_BIN: harmonyBin,
              HARMONY_ORCHESTRATION_ENABLED: "1",
              HARMONY_PERMISSION_RULES: policy,
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
        const lines = createInterface({ input: child.stdout });
        try {
          child.stdin.write(
            JSON.stringify({
              type: "prompt",
              id: "primary",
              message: "Run the local fixture.",
            }) + "\n",
          );
          let completed = false;
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "agent_settled") {
              completed = true;
              break;
            }
          }
          if (failure) throw failure;
          assert.ok(completed);
          if (invalid) assert.equal(requests, before);
          else {
            assert.ok(requests > before);
            assert.equal(index, cases.length + 1);
            await access(failedProbe);
          }
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
        await assert.rejects(access(join(cwd, "unexpected.txt")), {
          code: "ENOENT",
        });
      }
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);
