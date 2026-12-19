import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import {
  childAsideRows,
  savedChildCount,
} from "../../../src/sessions/children/aside.ts";
import {
  PrimaryCoordinator,
  type BranchBinding,
} from "../../../src/agents/coordination/coordinator.ts";
import type { DescendantPhase } from "../../../src/sessions/children/aside-activity.ts";
import { childReportRunner } from "../../../src/agents/coordination/runner.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const ESC = "\x1b";

test("sidebar skips journal verification only for branches without child markers", async () => {
  const manager = SessionManager.inMemory("/fixture");
  manager.appendCustomEntry("unrelated", {});
  const ctx = { sessionManager: manager, cwd: "/fixture" };
  assert.equal(await savedChildCount(ctx, "/fixture"), 0);
  manager.appendCustomEntry("harmony-secondary-session", {});
  await assert.rejects(
    savedChildCount(ctx, "/fixture"),
    /requires the current saved primary session/u,
  );
});

test.skipIf(!piCli || process.platform !== "linux")(
  "the sidebar counts native verified children only in the current saved Pi session",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-child-aside-"));
    const cwd = join(home, "project"),
      sessions = join(home, ".pi", "harmony", "sessions");
    await mkdir(cwd);
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    const parent = SessionManager.create(cwd, sessions);
    parent.appendMessage({
      role: "user",
      content: "PRIVATE PARENT FIXTURE",
      timestamp: Date.now(),
    });
    const ctx = { cwd, sessionManager: parent };
    const pi = {
      appendEntry: (type: string, data?: unknown) => {
        parent.appendCustomEntry(type, data);
      },
    };
    const binding = "a".repeat(64);
    const pin = {
      provider: "fixture",
      model: "fixture",
      thinking: "low" as const,
    };
    const noop = () => {};
    for (const complete of [true, false]) {
      const pending = await prepareSecondaryRound(
        ctx,
        home,
        binding,
        undefined,
        "PRIVATE TITLE FIXTURE",
        { initial: pin, bind: () => binding },
      );
      await claimSecondaryRound(ctx, home, pending, noop);
      protectChildParent(pi, ctx, pending, noop);
      const parentSession = parent.getSessionFile()!;
      const scope = { id: pending.sessionId, cwd, parentSession, ...pin };
      const admitted = await admitChildTurn(
        home,
        scope,
        1,
        "PRIVATE CHILD PROMPT",
      );
      if (complete) {
        const saved = await completeChildTurn(
          home,
          scope,
          admitted,
          "PRIVATE CHILD REPLY",
        );
        await saveSecondaryRound(
          pi,
          ctx,
          home,
          pending,
          binding,
          noop,
          saved.digest,
        );
      }
    }
    let screen = "";
    await using terminal = new Bun.Terminal({
      cols: 130,
      rows: 30,
      data(_terminal, bytes) {
        screen += Buffer.from(bytes).toString("utf8");
      },
    });
    const child = Bun.spawn(
      [
        process.execPath,
        piCli,
        "--session-dir",
        sessions,
        "--session",
        parent.getSessionFile()!,
        "--no-extensions",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        "--tui-mode",
        "fullscreen",
        "-e",
        fileURLToPath(new URL("./children-pi.ts", import.meta.url)),
      ],
      {
        cwd,
        terminal,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "xterm-256color",
          PI_OFFLINE: "1",
          HARMONY_BIN: harmonyBin,
          HARMONY_READ_ROOT: cwd,
          HARMONY_REQUIRE_READ_ROOT: "1",
          HARMONY_PRIMARY_AGENT: "harmony",
          HARMONY_PERMISSION_RULES: JSON.stringify({
            profile: "fixture",
            profiles: { fixture: [] },
          }),
        },
      },
    );
    try {
      const ready = performance.now() + 30_000;
      while (
        !screen.includes("CHILD_ASIDE_READY") &&
        child.exitCode === null &&
        performance.now() < ready
      )
        await Bun.sleep(100);
      assert.ok(
        screen.includes("CHILD_ASIDE_READY"),
        "Pi did not initialize the aside fixture.",
      );
      const waitFor = async (predicate: (value: string) => boolean) => {
        const until = performance.now() + 16_000;
        while (
          !predicate(screen) &&
          child.exitCode === null &&
          performance.now() < until
        ) {
          await Bun.sleep(400);
          terminal.write("/child-aside-proof\r");
        }
        assert.ok(predicate(screen), JSON.stringify(screen.slice(-3800)));
      };
      await waitFor((value) =>
        value.includes(
          'CHILD_ASIDE [{"label":"Secondary sessions","rows":["1 saved"]}]',
        ),
      );
      assert.doesNotMatch(
        screen
          .split("CHILD_ASIDE ")
          .slice(1)
          .map((part) => part.split(new RegExp(String.raw`${ESC}|\n`, "u"))[0])
          .join(" "),
        /PRIVATE/u,
      );
      screen = "";
      terminal.write("/new\r");
      await waitFor((value) => value.includes("CHILD_ASIDE []"));
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  70_000,
);

test("the real pyramid coordinator and child runner project actual descendant phases, never configuration or reports", async () => {
  const phases: DescendantPhase[] = [];
  const leafReady = Promise.withResolvers<void>();
  const allowLeaf = Promise.withResolvers<void>();
  let rootCalls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { model: string };
      if (path.startsWith("/leaf")) {
        leafReady.resolve();
        await allowLeaf.promise;
      }
      const choice =
        path.startsWith("/primary") && ++rootCalls === 1
          ? {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "worker-call",
                    type: "function",
                    function: {
                      name: "request_secondary",
                      arguments: '{"task":"PRIVATE NESTED TASK"}',
                    },
                  },
                ],
              },
            }
          : {
              finish_reason: "stop",
              message: { role: "assistant", content: "PRIVATE FIXTURE RESULT" },
            };
      return Response.json({ model: body.model, choices: [choice] });
    },
  });
  const route = (name: string) =>
    new URL("/" + name + "/chat/completions", server.url).href;
  const binding: BranchBinding = {
    session: "fixture",
    branch: "verified",
    workspaceRevision: "r",
    authorityRevision: "a",
    recipient: "operator",
  };
  const child = childReportRunner(
    {
      id: "primary-fixture",
      revision: "rev",
      model: "primary",
      url: route("primary"),
      instructions: "Review.",
    },
    undefined,
    {
      config: {
        id: "leaf-fixture",
        profile: "leaf",
        model: "leaf",
        url: route("leaf"),
      },
      instructions: "Summarize.",
      async verify() {
        return true;
      },
      async review() {
        return true;
      },
      activity(_preview, phase) {
        phases.push(phase);
      },
    },
  );
  const coordinator = new PrimaryCoordinator(binding, {
    current: () => binding,
    approve: async () => true,
    authorize: async () => true,
    run: child.run,
  });
  const rows = () =>
    childAsideRows(
      0,
      false,
      coordinator.operatorProgress().map(({ phase }) => ({
        name: "Primary",
        phase,
        ...(phases.length
          ? { descendant: { name: "Secondary", phase: phases.at(-1)! } }
          : {}),
      })),
    );
  try {
    coordinator.open({
      child: "primary-fixture",
      profileRevision: "rev",
      recipient: child.recipient,
      task: "PRIVATE PARENT TASK",
      inputs: [],
    });
    assert.deepEqual(rows(), ["Pyramidal", "└─ Primary · Review"]);
    const leafStarted = await Promise.race([
      leafReady.promise.then(() => true),
      Bun.sleep(12_000).then(() => false),
    ]);
    assert.ok(leafStarted, "The fixture leaf did not start.");
    assert.deepEqual(rows(), [
      "Pyramidal",
      "└─ Primary · Running",
      "   └─ Secondary · Running",
    ]);
    allowLeaf.resolve();
    const deadline = performance.now() + 8_000;
    while (
      coordinator.operatorProgress()[0]?.phase !== "report_ready" &&
      performance.now() < deadline
    )
      await Bun.sleep(10);
    assert.deepEqual(phases, ["review", "running", "ready", "done"]);
    assert.deepEqual(rows(), [
      "Pyramidal",
      "└─ Primary · Ready",
      "   └─ Secondary · Done",
    ]);
    assert.doesNotMatch(rows().join("\n"), /PRIVATE/u);
    coordinator.close();
    assert.deepEqual(rows(), []);
  } finally {
    allowLeaf.resolve();
    coordinator.close();
    server.stop(true);
  }
}, 28_000);

test("sidebar folds excess pyramid branches without leaving a descendant orphaned", () => {
  const rows = childAsideRows(
    64,
    true,
    Array.from({ length: 8 }, () => ({
      name: "Primary",
      phase: "running" as const,
      descendant: { name: "Secondary", phase: "running" as const },
    })),
  );
  assert.equal(rows.length, 7);
  assert.deepEqual(rows.slice(0, 4), [
    "64 saved shown · 1 running",
    "Pyramidal",
    "├─ Primary · Running",
    "│  └─ Secondary · Running",
  ]);
  assert.equal(rows.at(-1), "└─ +6 more");
});
