import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { piCli as cli } from "../../fixtures/paths.ts";

test.skipIf(!cli)(
  "Pi saves and restores the model-facing plan and summary provenance",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-plan-wire-"));
    const home = join(dir, "home");
    const cwd = join(dir, "project");
    const sessions = join(dir, "sessions");
    await Promise.all([mkdir(home), mkdir(cwd), mkdir(sessions)]);
    const fixture = fileURLToPath(new URL("./wire-pi.ts", import.meta.url));
    async function run(
      mode: "seed" | "first" | "resume",
      session?: string,
    ): Promise<string> {
      assert.ok(cli);
      const child = spawn(
        process.execPath,
        [
          cli,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "-e",
          fixture,
          ...(session
            ? [
                "--session",
                session,
                "--provider",
                "harmony-plan-fixture",
                "--model",
                "local",
              ]
            : ["--no-session"]),
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "dumb",
            PI_OFFLINE: "1",
            HARMONY_PLAN_FIXTURE_MODE: mode,
            HARMONY_PLAN_FIXTURE_SESSIONS: sessions,
          },
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(() => child.kill("SIGKILL"), 14_000);
      try {
        if (session)
          child.stdin.write(
            JSON.stringify({
              type: "prompt",
              id: "test",
              message: "Run offline fixture.",
            }) + "\n",
          );
        let confirmed = false;
        const widgets: string[] = [];
        for await (const line of lines) {
          if (mode === "seed" && line.startsWith("HARMONY_PLAN_SEED "))
            return line.slice("HARMONY_PLAN_SEED ".length);
          if (line === `HARMONY_PLAN_WIRE ${mode}`) confirmed = true;
          const event = parseRpcEvent(line);
          if (!event) continue;
          if (
            event.method === "setWidget" &&
            event.widgetKey === "harmony-plan" &&
            event.widgetLines?.[0]
          ) {
            widgets.push(event.widgetLines[0]);
          }
          if (event.type === "agent_settled" && session) {
            assert.ok(confirmed, `Provider fixture did not confirm ${mode}`);
            assert.ok(
              widgets.some((text) => text.includes("1/1 completed")),
              `Plan widget never showed completion during ${mode}`,
            );
            return session;
          }
        }
        throw new Error(`Pi closed before the ${mode} fixture completed`);
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 2000);
        try {
          await closed;
        } finally {
          clearTimeout(stop);
        }
      }
    }
    try {
      const session = await run("seed");
      await run("first", session);
      await run("resume", session);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  50_000,
);
