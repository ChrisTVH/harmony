import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Request = Type.Object({
  model: Type.String(),
  temperature: Type.Optional(Type.Number()),
  top_p: Type.Optional(Type.Number()),
  reasoning_effort: Type.Optional(Type.String()),
  tools: Type.Optional(Type.Array(Type.Unknown())),
});
interface Scenario {
  fields: string;
  requests: number;
  reason?: string;
  check?: (request: ReturnType<typeof checked<typeof Request>>) => void;
  tool?: boolean;
  violatesLimit?: boolean;
  retry?: boolean;
}

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi applies primary generation settings, bounds steps and restores native defaults",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-generation-wire-"));
    const agents = join(home, ".pi", "harmony", "agents");
    const cwd = join(home, "project");
    const scenarios: Scenario[] = [
      {
        fields:
          "model: generation-fixture/plain\ntemperature: 0\ntop_p: 0.75\nmax_steps: 2",
        requests: 3,
        tool: true,
        retry: true,
        check: (request) => {
          assert.equal(request.model, "plain");
          assert.equal(request.temperature, 0);
          assert.equal(request.top_p, 0.75);
        },
      },
      {
        fields: "",
        requests: 1,
        check: (request) => {
          assert.equal(request.model, "native");
          assert.equal(request.temperature, undefined);
          assert.equal(request.top_p, undefined);
          assert.equal(request.reasoning_effort, undefined);
        },
      },
      {
        fields: "model: generation-fixture/reasoning\nthinking: high",
        requests: 1,
        check: (request) => {
          assert.equal(request.model, "reasoning");
          assert.equal(request.reasoning_effort, "high");
          assert.equal(request.temperature, undefined);
          assert.equal(request.top_p, undefined);
        },
      },
      {
        fields: "max_steps: 1",
        requests: 1,
        reason: "step limit",
        violatesLimit: true,
        check: (request) => assert.equal(request.tools?.length ?? 0, 0),
      },
      {
        fields: "model: generation-fixture/reasoning\ntop_p: 0.5",
        requests: 0,
        reason: "non-reasoning",
      },
      {
        fields: "thinking: xhigh",
        requests: 0,
        reason: "requested thinking level",
      },
      {
        fields: "model: generation-fixture/missing",
        requests: 0,
        reason: "model is not available",
      },
      {
        fields: "",
        requests: 1,
        check: (request) => assert.equal(request.model, "native"),
      },
    ];
    let current: Scenario | undefined;
    let calls = 0;
    let failure: unknown;
    const provider = createServer(async (req, res) => {
      try {
        const active = current;
        assert.ok(active);
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const request = checked(Request, JSON.parse(raw));
        calls++;
        assert.ok(
          calls <= active.requests,
          "A blocked step must not reach the provider.",
        );
        active.check?.(request);
        if (active.retry && calls === 1) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "0",
          });
          res.end(
            JSON.stringify({
              error: { message: "Fixture retry", type: "rate_limit_error" },
            }),
          );
          return;
        }
        const frame = (delta: object, finish_reason: string | null): string =>
          `data: ${JSON.stringify({
            id: "generation-fixture",
            object: "chat.completion.chunk",
            model: request.model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const useTool =
          active.violatesLimit || (active.tool && calls < active.requests);
        if (
          (active.tool && calls === active.requests) ||
          active.violatesLimit
        ) {
          assert.equal(request.tools?.length ?? 0, 0);
          assert.match(raw, /harmony_final_step/);
        } else if (active.tool) assert.ok(request.tools?.length);
        const delta = useTool
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "limited-tool",
                  type: "function",
                  function: { name: "harmony_status", arguments: "{}" },
                },
              ],
            }
          : { role: "assistant", content: "Verified" };
        res.end(
          frame(delta, null) +
            frame({}, useTool ? "tool_calls" : "stop") +
            "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(400).end();
      }
    });
    try {
      await mkdir(agents, { recursive: true });
      await mkdir(cwd);
      const install = async (scenario: Scenario): Promise<void> => {
        current = scenario;
        calls = 0;
        const content = [
          "---",
          "role: primary",
          "name: Fixture",
          "description: Probe generation settings.",
          ...(scenario.fields ? [scenario.fields] : []),
          "---",
          "Run the synthetic test.",
        ].join("\n");
        await writeFile(join(agents, "fixture.md"), content);
      };
      const first = scenarios[0];
      assert.ok(first);
      await install(first);
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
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
          "generation-fixture",
          "--model",
          "native",
          "--thinking",
          "off",
          "-e",
          fileURLToPath(new URL("./generation-pi.ts", import.meta.url)),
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
            HARMONY_PRIMARY_AGENT: "fixture",
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
            HARMONY_PERMISSION_RULES: JSON.stringify({
              profile: "primary",
              profiles: {
                primary: [
                  { action: "status", resource: "backend", effect: "allow" },
                ],
              },
            }),
          },
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 24_000);
      const send = () =>
        child.stdin.write(
          JSON.stringify({ type: "prompt", message: "Run the fixture." }) +
            "\n",
        );
      try {
        let index = 0;
        let warned = false;
        let rejectedTool = false;
        send();
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (
            event?.type === "extension_ui_request" &&
            event.method === "notify" &&
            current?.reason &&
            line.includes(current.reason)
          )
            warned = true;
          if (
            event?.type === "tool_execution_end" &&
            line.includes("harmony_status") &&
            current?.violatesLimit
          ) {
            assert.match(
              line,
              /last Harmony model step is reserved for the final answer/u,
            );
            rejectedTool = true;
          }
          if (event?.type !== "agent_settled") continue;
          if (failure) throw failure;
          assert.equal(calls, current?.requests);
          assert.equal(warned, current?.reason !== undefined);
          if (current?.violatesLimit) assert.ok(rejectedTool);
          const next = scenarios[++index];
          if (!next) break;
          await install(next);
          warned = false;
          rejectedTool = false;
          send();
        }
        assert.equal(index, scenarios.length);
      } finally {
        clearTimeout(watchdog);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1500);
        await closed;
        clearTimeout(stop);
      }
    } finally {
      provider.close();
      provider.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  29_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi restores the journaled model before dispatching a resumed turn",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-generation-recovery-"));
    const agents = join(home, ".pi", "harmony", "agents");
    const cwd = join(home, "project");
    const sessions = join(home, "sessions");
    let requests = 0;
    let failure: unknown;
    const provider = createServer(async (req, res) => {
      try {
        const body = checked(
          Request,
          JSON.parse(
            Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
          ),
        );
        assert.equal(body.model, "native");
        assert.equal(body.reasoning_effort, undefined);
        requests++;
        const frame = (delta: object, finish_reason: string | null): string =>
          `data: ${JSON.stringify({
            id: "recovery-fixture",
            object: "chat.completion.chunk",
            model: "native",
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
    try {
      await mkdir(agents, { recursive: true });
      await Promise.all([mkdir(cwd), mkdir(sessions)]);
      await writeFile(
        join(agents, "fixture.md"),
        "---\nrole: primary\nname: Fixture\ndescription: Check interrupted selection.\n---\nUse test data only.",
      );
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
      assert.ok(address && typeof address !== "string");
      async function launch(resume?: string): Promise<void> {
        assert.ok(piCli && address && typeof address !== "string");
        const session = resume
          ? ["--session", resume]
          : [
              "--session-dir",
              sessions,
              "--provider",
              "generation-fixture",
              "--model",
              "native",
              "--thinking",
              "off",
            ];
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            ...session,
            "--no-extensions",
            "--no-builtin-tools",
            "--no-mcp",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "-e",
            fileURLToPath(new URL("./generation-pi.ts", import.meta.url)),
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
              HARMONY_PRIMARY_AGENT: "fixture",
              HARMONY_FIXTURE_SEED_RECOVERY: resume ? undefined : "1",
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "primary",
                profiles: { primary: [] },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const lines = createInterface({ input: child.stdout });
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 12_000);
        try {
          child.stdin.write(
            JSON.stringify({
              type: "prompt",
              message: "A synthetic recovery fixture.",
            }) + "\n",
          );
          let settled = false;
          for await (const line of lines) {
            if (parseRpcEvent(line)?.type !== "agent_settled") continue;
            if (failure) throw failure;
            settled = true;
            break;
          }
          assert.ok(settled);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
      }
      await launch();
      const name = (await readdir(sessions)).find((file) =>
        file.endsWith(".jsonl"),
      );
      assert.ok(name);
      const path = join(sessions, name);
      const journal = await readFile(path, "utf8");
      assert.match(
        journal,
        /"customType":"harmony-primary-generation-recovery","data":\{"state":"pending"/u,
      );
      assert.match(
        journal,
        /"type":"model_change"[^\n]*"modelId":"reasoning"/u,
      );
      assert.doesNotMatch(journal, /"state":"cleared"/u);
      await launch(path);
      assert.equal(requests, 2);
      assert.match(
        await readFile(path, "utf8"),
        /"customType":"harmony-primary-generation-recovery","data":\{"state":"cleared"/u,
      );
    } finally {
      provider.close();
      provider.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  28_000,
);
