import assert from "node:assert/strict";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { piCli as cli } from "../../fixtures/paths.ts";

test.skipIf(!cli)(
  "Pi projects visual declarations without changing the branch loadout",
  async () => {
    assert.ok(cli);
    const temp = await mkdtemp(join(tmpdir(), "harmony-vision-"));
    const home = join(temp, "home");
    const cwd = join(temp, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const fixture = fileURLToPath(new URL("./loadout-pi.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      [
        "run",
        "--bun",
        cli,
        "--mode",
        "rpc",
        "--provider",
        "harmony-fixture",
        "--model",
        "plain",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-builtin-tools",
        "-e",
        fixture,
      ],
      {
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "dumb",
          PI_OFFLINE: "1",
        },
        cwd,
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const close = once(child, "close");
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    let counter = 0;
    let requests = 0;
    async function command(body: object, expectView?: boolean): Promise<void> {
      const id = String(++counter);
      child.stdin.write(JSON.stringify({ id, ...body }) + "\n");
      let accepted = false;
      let sent = false;
      for (;;) {
        const line = await lines.next();
        if (line.done)
          throw new Error("Pi RPC fixture exited before completing the test.");
        if (line.value.startsWith("FIXTURE_TOOLS ")) {
          const payload = checked(
            Type.Object({ names: Type.Array(Type.String()) }),
            JSON.parse(line.value.slice("FIXTURE_TOOLS ".length)),
          );
          expect(payload.names).toContain("harmony_read");
          assert.ok(typeof expectView === "boolean");
          expect(payload.names.includes("harmony_view")).toBe(expectView);
          sent = true;
          requests++;
          continue;
        }
        const event = parseRpcEvent(line.value);
        if (!event) continue;
        if (event.type === "response" && event.id === id) {
          if (!event.success) throw new Error(event.error);
          accepted = true;
          if (expectView === undefined) return;
        }
        if (event.type === "agent_settled" && expectView !== undefined) {
          expect(accepted && sent).toBe(true);
          return;
        }
      }
    }
    const model = (modelId: string) =>
      command({ type: "set_model", provider: "harmony-fixture", modelId });
    const turn = (expectView: boolean) =>
      command({ type: "prompt", message: "fixture" }, expectView);
    const slash = (name: string) =>
      command({ type: "prompt", message: `/${name}` });
    try {
      await turn(false);
      await model("vision");
      await turn(true);
      await slash("harmony-checkpoint");
      await model("plain");
      await turn(false);
      await slash("harmony-return");
      await model("vision");
      await turn(true);
      await slash("harmony-disable-view");
      await model("plain");
      await turn(false);
      await model("vision");
      await turn(false);
      expect(requests).toBe(6);
    } finally {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      try {
        await close;
      } finally {
        clearTimeout(timer);
      }
      await rm(temp, { recursive: true, force: true });
    }
  },
  30_000,
);
