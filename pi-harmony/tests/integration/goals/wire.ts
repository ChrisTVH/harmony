import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseGoalInput } from "../../../src/goals/operator.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { decodeResponse, encodeRequest } from "../../../src/transport/frame.ts";

const Event = Type.Object({
  type: Type.String(),
  id: Type.Optional(Type.String()),
  success: Type.Optional(Type.Boolean()),
  method: Type.Optional(Type.String()),
  options: Type.Optional(Type.Array(Type.String())),
  message: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

const OBJECTIVE = "PRIVATE verify goal replay";
const CRITERION = "Keep goal data local";
const EVIDENCE = "commit abc123: tests passed";

async function fixture(
  fn: (home: string, cwd: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "harmony-goals-"));
  const home = join(dir, "home");
  const cwd = join(dir, "project");
  try {
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(cwd)]);
    await fn(home, cwd);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function env(
  home: string,
  cwd: string,
  profile = "primary",
): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: process.env.PATH,
    TERM: "dumb",
    PI_OFFLINE: "1",
    HARMONY_BIN: harmonyBin,
    HARMONY_READ_ROOT: cwd,
    HARMONY_PERMISSION_RULES: JSON.stringify({
      profile,
      profiles: { [profile]: [] },
    }),
  };
}

function recordPath(
  home: string,
  key: unknown,
  id: number,
  archived = false,
): string {
  assert.ok(typeof key === "string");
  const namespace = createHash("sha256").update(key).digest("hex");
  return join(
    home,
    ".pi",
    "harmony",
    "goals",
    "v2",
    namespace,
    ...(archived ? ["archive"] : []),
    `${id}.json`,
  );
}

async function backend(
  runtime: NodeJS.ProcessEnv,
  cwd: string,
  operation: string,
  params?: unknown,
  ordinary = false,
) {
  const proc = Bun.spawn(
    [harmonyBin, ...(ordinary ? [] : ["--operator-goals"])],
    {
      cwd,
      env: runtime,
      stdin: new Blob([
        encodeRequest("test", operation, params, true, "Goals"),
      ]),
      stdout: "pipe",
    },
  );
  const [code, output] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).arrayBuffer(),
  ]);
  assert.equal(code, 0);
  const line = Buffer.from(output);
  assert.equal(line.at(-1), 10);
  return decodeResponse(line.subarray(0, -1), "test");
}

test("standalone goal parses OpenCode-style objectives and bounded local controls", () => {
  assert.equal(parseGoalInput(" "), "status");
  assert.deepEqual(parseGoalInput(' "Ship the release" '), {
    command: "new",
    objective: "Ship the release",
  });
  assert.deepEqual(parseGoalInput("Ship the release"), {
    command: "new",
    objective: "Ship the release",
  });
  assert.deepEqual(parseGoalInput("PAUSE"), { command: "pause" });
  assert.deepEqual(parseGoalInput('"pause"'), {
    command: "new",
    objective: "pause",
  });
  assert.deepEqual(parseGoalInput("show 1"), { command: "show", id: 1 });
  assert.deepEqual(parseGoalInput('"Show weekly progress"'), {
    command: "new",
    objective: "Show weekly progress",
  });
  assert.equal(parseGoalInput("attach 0"), undefined);
  assert.equal(parseGoalInput("archive 1 extra"), undefined);
  assert.equal(parseGoalInput("é".repeat(257)), undefined);
  assert.equal(parseGoalInput("a\nb"), undefined);
});

test("goals stay outside the tool router and reject stale, replaced or foreign scope", async () => {
  await fixture(async (home, cwd) => {
    const runtime = env(home, cwd);
    const scope = await backend(runtime, cwd, "goal.scope");
    assert.equal(scope.status, "ok");
    const request = (input: object) => ({ scope: scope.result, input });
    const error = (
      response: Awaited<ReturnType<typeof backend>>,
      code: string,
    ): void => {
      assert.equal(response.status, "error");
      assert.equal(response.error.code, code);
    };
    error(
      await backend(runtime, cwd, "goal", request({ command: "list" }), true),
      "unknown_operation",
    );
    assert.equal(
      (
        await backend(
          runtime,
          cwd,
          "goal",
          request({
            command: "new",
            objective: OBJECTIVE,
            criteria: [CRITERION],
          }),
        )
      ).status,
      "ok",
    );
    const update = request({
      command: "update",
      id: 1,
      revision: 1,
      change: { kind: "pause" },
    });
    const updates = await Promise.all([
      backend(runtime, cwd, "goal", update),
      backend(runtime, cwd, "goal", update),
    ]);
    assert.equal(updates.filter((value) => value.status === "ok").length, 1);
    error(await backend(runtime, cwd, "goal", update), "goal_stale");
    const other = env(home, cwd, "other");
    const otherScope = await backend(other, cwd, "goal.scope");
    assert.equal(otherScope.status, "ok");
    error(
      await backend(other, cwd, "goal", {
        scope: otherScope.result,
        input: { command: "attach", id: 1 },
      }),
      "goal_not_found",
    );
    error(
      await backend(
        { ...runtime, HARMONY_PERMISSION_RULES: "{}" },
        cwd,
        "goal.scope",
      ),
      "goal_scope",
    );
    await rename(cwd, cwd + "-original");
    await mkdir(cwd);
    error(
      await backend(
        runtime,
        cwd,
        "goal",
        request({ command: "attach", id: 1 }),
      ),
      "goal_scope",
    );
    const replacement = await backend(runtime, cwd, "goal.scope");
    assert.equal(replacement.status, "ok");
    error(
      await backend(runtime, cwd, "goal", {
        scope: replacement.result,
        input: { command: "attach", id: 1 },
      }),
      "goal_not_found",
    );
    await writeFile(recordPath(home, scope.result, 1), "{}");
    const otherProject = {
      scope: replacement.result,
      input: { command: "list" },
    };
    const cleanList = await backend(runtime, cwd, "goal", otherProject);
    assert.equal(cleanList.status, "ok");
    assert.deepEqual(cleanList.result, []);
    const oldPath = cwd + "-original";
    await rm(cwd, { recursive: true });
    await rename(oldPath, cwd);
    error(
      await backend(runtime, cwd, "goal", request({ command: "list" })),
      "goal_corrupt",
    );
    const cleanProfile = await backend(other, cwd, "goal", {
      scope: otherScope.result,
      input: { command: "new", objective: OBJECTIVE, criteria: [CRITERION] },
    });
    assert.equal(cleanProfile.status, "ok");
    assert.ok(
      Value.Check(Type.Object({ id: Type.Literal(1) }), cleanProfile.result),
    );
    const cleanRequest = (input: object) => ({
      scope: otherScope.result,
      input,
    });
    error(
      await backend(
        other,
        cwd,
        "goal",
        cleanRequest({ command: "archive", id: 1, revision: 1, confirm: true }),
      ),
      "goal_transition",
    );
    assert.equal(
      (
        await backend(
          other,
          cwd,
          "goal",
          cleanRequest({
            command: "update",
            id: 1,
            revision: 1,
            change: { kind: "abandon", confirm: true },
          }),
        )
      ).status,
      "ok",
    );
    error(
      await backend(
        other,
        cwd,
        "goal",
        cleanRequest({ command: "archive", id: 1, revision: 1, confirm: true }),
      ),
      "goal_stale",
    );
    error(
      await backend(
        other,
        cwd,
        "goal",
        cleanRequest({
          command: "archive",
          id: 1,
          revision: 2,
          confirm: false,
        }),
      ),
      "goal_transition",
    );
  });
});

test.skipIf(!piCli)(
  "Pi goals survive separate interactive sessions without sending goal records to a model",
  async () => {
    await fixture(async (home, cwd) => {
      const cli = piCli;
      assert.ok(cli);
      const fixturePath = fileURLToPath(
        new URL("./wire-pi.ts", import.meta.url),
      );
      interface Action {
        text: string;
        input?: string[];
        choose?: string;
        note?: string;
        switchBranch?: true;
        before?: () => Promise<void>;
      }
      async function session(actions: Action[]): Promise<void> {
        assert.ok(cli);
        const child = spawn(
          process.execPath,
          [
            cli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-mcp",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-session",
            "-e",
            fixturePath,
            "--provider",
            "harmony-goal-fixture",
            "--model",
            "first",
          ],
          {
            cwd,
            env: env(home, cwd),
            stdio: ["pipe", "pipe", "inherit"],
          },
        );
        const closed = once(child, "close");
        const lines = createInterface({ input: child.stdout });
        const timer = setTimeout(() => child.kill("SIGKILL"), 32_000);
        const send = (event: object): void => {
          child.stdin.write(JSON.stringify(event) + "\n");
        };
        let index = 0;
        let notes: string[] = [];
        let providerCalls = 0;
        let abandonedDialog: string | undefined;
        let branchDone = false;
        let commandDone = false;
        async function next(): Promise<void> {
          const action = actions[index];
          assert.ok(action);
          await action.before?.();
          send({
            type: action.text === "switch" ? "set_model" : "prompt",
            id: String(index),
            ...(action.text === "switch"
              ? { provider: "harmony-goal-fixture", modelId: "second" }
              : { message: action.text }),
          });
        }
        try {
          await next();
          for await (const line of lines) {
            if (line === "HARMONY_GOAL_PROVIDER_CALLED") {
              providerCalls++;
              continue;
            }
            let raw: unknown;
            try {
              raw = JSON.parse(line);
            } catch {
              continue;
            }
            if (!Value.Check(Event, raw)) continue;
            const event = raw;
            const action = actions[index];
            assert.ok(action);
            if (event.type === "extension_ui_request" && event.id) {
              if (event.method === "notify") notes.push(event.message ?? "");
              if (event.method === "input") {
                if (action.switchBranch) {
                  assert.equal(abandonedDialog, undefined);
                  abandonedDialog = event.id;
                  send({
                    type: "prompt",
                    id: "branch",
                    message: "/goal-fixture-switch-branch",
                  });
                  continue;
                }
                const value = action.input?.shift();
                assert.notEqual(
                  value,
                  undefined,
                  `Unexpected input: ${action.text}`,
                );
                send({ type: "extension_ui_response", id: event.id, value });
              }
              if (event.method === "select") {
                const value = event.options?.includes("Next page")
                  ? "Next page"
                  : action.choose;
                assert.ok(
                  value && event.options?.includes(value),
                  `Unexpected review: ${action.text}`,
                );
                send({ type: "extension_ui_response", id: event.id, value });
              }
            }
            const modelPrompt =
              !action.text.trimStart().startsWith("/") &&
              action.text !== "switch";
            if (action.switchBranch) {
              if (
                event.type !== "response" ||
                (event.id !== "branch" && event.id !== String(index))
              )
                continue;
              assert.ok(event.success, event.error);
              if (event.id === "branch") branchDone = true;
              else commandDone = true;
              if (!branchDone || !commandDone) continue;
              assert.ok(abandonedDialog);
              // Only send the old reply after observing resolution without it.
              send({
                type: "extension_ui_response",
                id: abandonedDialog,
                value: "late, not saved",
              });
            } else if (
              event.type === "response" &&
              event.id === String(index)
            ) {
              assert.ok(event.success, event.error);
              if (modelPrompt) continue;
            } else if (!(event.type === "agent_settled" && modelPrompt))
              continue;
            if (action.note)
              assert.ok(
                notes.some((note) => note.includes(action.note ?? "")),
                JSON.stringify(notes),
              );
            notes = [];
            index++;
            if (index === actions.length) break;
            await next();
          }
          assert.equal(index, actions.length);
          assert.equal(
            providerCalls,
            actions.filter((a) => a.text === "Check local isolation.").length,
          );
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1_000);
          try {
            await closed;
          } finally {
            clearTimeout(stop);
          }
        }
      }
      await session([
        {
          text: "/goal\tFormat the handbook",
          note: "The local command was not run",
        },
        {
          text: "  /harmony fixture test",
          note: "The local command was not run",
        },
        {
          text: "/goal\nFormat the handbook",
          note: "The local command was not run",
        },
        { text: "/goal show weekly progress", note: "Quote an objective" },
        { text: "/goal", note: "No goal is attached" },
        {
          text: "/goal new",
          input: ["é".repeat(257), OBJECTIVE, "é".repeat(121), CRITERION, ""],
          note: "Created and attached",
        },
        { text: "/goal complete", note: "evidence for every criterion" },
        {
          text: "/goal evidence",
          input: ["référence 1", EVIDENCE],
          choose: `1. ${CRITERION}`,
          note: "revision 2",
        },
      ]);
      await session([
        { text: "/goal show", note: "Attach a goal first" },
        { text: "/goal attach 1", note: "No work was started" },
        { text: "/goal clear", note: "Its local record was kept" },
        { text: "/goal clear", note: "No goal is attached" },
        { text: "/goal attach 1", note: "No work was started" },
        {
          text: "/goal-fixture-suggestions open",
          note: "Verified scoped goal suggestions",
        },
        { text: "/goal show", choose: "Done" },
        { text: "switch" },
        { text: "Check local isolation." },
        { text: "/goal complete", choose: "Cancel" },
        {
          text: "/goal complete",
          choose: "Complete goal",
          note: "completed, revision 3",
        },
        { text: "/goal attach 1", note: "goal_closed" },
        { text: "/goal archive 1", choose: "Cancel" },
        {
          text: "/goal-fixture-suggestions completed",
          note: "Verified scoped goal suggestions",
        },
        {
          text: "/goal archive 1",
          choose: "Archive goal",
          note: "Archived goal #1",
        },
        { text: "/goal archive 1", note: "already archived" },
        {
          text: "/goal-fixture-suggestions archived",
          note: "Verified scoped goal suggestions",
        },
        { text: "/goal list", note: "No local goals" },
        { text: "/goal show 1", choose: "Done" },
        { text: "/goal new", switchBranch: true },
        { text: "/goal list", note: "No local goals" },
      ]);
      const outsideUpdate =
        (kind: "pause" | "abandon", revision: number) => async () => {
          const runtime = env(home, cwd);
          const scope = await backend(runtime, cwd, "goal.scope");
          assert.ok(scope.status === "ok");
          const result = await backend(runtime, cwd, "goal", {
            scope: scope.result,
            input: {
              command: "update",
              id: 2,
              revision,
              change: kind === "pause" ? { kind } : { kind, confirm: true },
            },
          });
          assert.equal(result.status, "ok");
        };
      await session([
        {
          text: '/goal "Objective from the command"',
          input: ["Synthetic local criterion", ""],
          note: "Created and attached goal #2",
        },
        { text: "/goal PAUSE", note: "paused, revision 2" },
        { text: "/goal resume", note: "open, revision 3" },
        { text: "/goal show 1", choose: "Done" },
        { text: "/goal-fixture-aside Open", note: "Verified goal card." },
        { text: "/goal", choose: "Done", before: outsideUpdate("pause", 3) },
        { text: "/goal-fixture-aside Paused", note: "Verified goal card." },
        { text: "/goal", choose: "Done", before: outsideUpdate("abandon", 4) },
        { text: "/goal-fixture-aside empty", note: "Verified goal card." },
        { text: "/goal clear", note: "No goal is attached" },
        { text: "/goal show 2", choose: "Done" },
      ]);
      const scope = await backend(env(home, cwd), cwd, "goal.scope");
      assert.equal(scope.status, "ok");
      const saved = await readFile(
        recordPath(home, scope.result, 1, true),
        "utf8",
      );
      assert.ok(saved.includes(EVIDENCE));
      assert.match(saved, /"state":"completed"/u);
    });
  },
  65_000,
);
