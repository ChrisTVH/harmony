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
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { piCli, harmonyBin } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
});
const Content = Type.Object({ content: Type.String() });
const Job = Type.Object({
  job_id: Type.String(),
  status: Type.Literal("ready"),
});

export function waitForJob(result: string): { action: "wait"; job_id: string } {
  return { action: "wait", job_id: checked(Job, JSON.parse(result)).job_id };
}

export const unavailable = !piCli || process.platform !== "linux";

export interface Scenario {
  profiles: readonly object[];
  policy: object;
  prepare(paths: { agents: string; cwd: string }): Promise<void>;
  steps: readonly ((previous: string, raw: string) => object | void)[];
  worker?: (raw: string) => string | Promise<string>;
  workerChoice?: (raw: string) => object | Promise<object>;
  workerBearer?: string;
  inspectAuthorization?(
    route: "primary" | "worker",
    authorization: string | undefined,
  ): void;
  effects?: true;
  savedEffect?: true;
  skills?: true;
  codeMode?: true;
  mcp?: {
    share?: false;
    beforeList?(agents: string): Promise<void>;
    beforeRead?(agents: string): Promise<void>;
  };
  beforeCodeApproval?(cwd: string): Promise<void>;
  web?: {
    backend(temp: string, agents: string): Promise<string>;
    approve?: boolean;
    beforeApproval?(): Promise<void>;
  };
  beforeSkillApproval?(): Promise<void>;
  beforePatchApproval?(cwd: string): Promise<void>;
  verify?(cwd: string, sessions: string): Promise<void>;
  revokeAtDelivery?: string;
  switchRecipient?: true;
  cancelAsOperator?: true;
}

export async function runScenario(
  scenario: Scenario,
): Promise<{ approvals: number; calls: number; journal: string }> {
  assert.ok(piCli);
  const temp = await mkdtemp(join(tmpdir(), "harmony-secondary-scenario-"));
  const home = join(temp, "home");
  const project = join(temp, "project");
  const cwd = scenario.effects ? project : join(project, "src");
  const agents = join(home, ".pi", "harmony", "agents");
  const sessions = scenario.savedEffect
    ? join(home, ".pi", "harmony", "sessions")
    : join(temp, "sessions");
  const lease = "writer.0123456789";
  const leaseDir = join(sessions, ".retention-writers");
  let approvals = 0;
  let calls = 0;
  let phase = 0;
  let failure: unknown;
  const provider = createServer(async (req, res) => {
    try {
      const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
      const { model, messages } = checked(Request, JSON.parse(raw));
      if (req.url === "/worker/chat/completions") {
        scenario.inspectAuthorization?.("worker", req.headers.authorization);
        calls++;
        const choice = scenario.workerChoice
          ? await scenario.workerChoice(raw)
          : await (async () => {
              assert.ok(scenario.worker, "Unexpected worker call");
              const content = await scenario.worker(raw);
              return {
                finish_reason: "stop",
                message: { role: "assistant", content },
              };
            })();
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ model, choices: [choice] }));
        return;
      }
      assert.equal(req.url, "/primary/chat/completions");
      scenario.inspectAuthorization?.("primary", req.headers.authorization);
      const step = scenario.steps[phase++];
      assert.ok(step, "Unexpected primary call");
      const freshTurn =
        phase === 1 ||
        (scenario.switchRecipient && (phase === 3 || phase === 5));
      const next = step(
        freshTurn ? "" : checked(Content, messages.at(-1)).content,
        raw,
      );
      const frame = (delta: object, finish_reason: string | null): string =>
        "data: " +
        JSON.stringify({
          id: "primary",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n";
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
        (next
          ? frame(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call-" + phase,
                    type: "function",
                    function: {
                      name: "harmony_delegate",
                      arguments: JSON.stringify(next),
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
      failure ??= error;
      res.writeHead(500).end();
    }
  });
  try {
    await Promise.all([
      mkdir(cwd, { recursive: true }),
      mkdir(agents, { recursive: true }),
      mkdir(sessions, { recursive: true, mode: 0o700 }),
    ]);
    if (scenario.savedEffect) {
      await mkdir(leaseDir, { mode: 0o700 });
      await Promise.all(
        ["gate", lease].map((name) =>
          writeFile(join(leaseDir, name), "", { mode: 0o600 }),
        ),
      );
    }
    await scenario.prepare({ agents, cwd });
    const backend = scenario.web
      ? await scenario.web.backend(temp, agents)
      : harmonyBin;
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    const address = provider.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const program = scenario.savedEffect ? "/bin/sh" : process.execPath;
    const prefix = scenario.savedEffect
      ? [
          "-c",
          'exec 9< "$HARMONY_FIXTURE_LEASE_FILE"; /usr/bin/flock -n -x 9 || exit 1; exec "$@"',
          "lease-fixture",
          process.execPath,
        ]
      : [];
    const child = spawn(
      program,
      [
        ...prefix,
        piCli,
        "--mode",
        "rpc",
        "--no-extensions",
        "--no-builtin-tools",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        "--session-dir",
        sessions,
        "-e",
        fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
        "--provider",
        "primary-fixture",
        "--model",
        "primary",
        ...(scenario.switchRecipient ? ["--thinking", "high"] : []),
      ],
      {
        cwd,
        stdio: ["pipe", "pipe", "inherit"],
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "dumb",
          PI_OFFLINE: "1",
          HARMONY_BIN: backend,
          HARMONY_READ_ROOT: project,
          HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
          HARMONY_SECONDARY_ENABLED: "1",
          HARMONY_SECONDARY_MODEL: "secondary",
          HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
          ...(scenario.workerBearer === undefined
            ? {}
            : { HARMONY_SECONDARY_TOKEN: scenario.workerBearer }),
          HARMONY_SECONDARY_PROFILES: JSON.stringify(scenario.profiles),
          HARMONY_PERMISSION_RULES: JSON.stringify(scenario.policy),
          ...(scenario.savedEffect
            ? {
                HARMONY_RETENTION_LEASE: lease,
                HARMONY_FIXTURE_LEASE_FILE: join(leaseDir, lease),
              }
            : {}),
          ...(scenario.web
            ? { HARMONY_WEBFETCH_ENABLED: "1", HARMONY_WEBSEARCH_MODE: "auto" }
            : {}),
          ...(scenario.skills ? { HARMONY_SKILLS_ENABLED: "1" } : {}),
          ...(scenario.codeMode ? { HARMONY_CODEMODE: "1" } : {}),
          ...(scenario.effects
            ? {
                HARMONY_APPLY_PATCH_ROOT: project,
                HARMONY_APPLY_PATCH_TRUSTED: "1",
                HARMONY_TERMINAL_MODE: "isolated",
                HARMONY_TERMINAL_ROOT: project,
              }
            : {}),
          ...(scenario.switchRecipient
            ? { HARMONY_FIXTURE_SWITCH_RECIPIENT: "1" }
            : {}),
          ...(scenario.revokeAtDelivery
            ? {
                HARMONY_FIXTURE_REVOKE_AT_DELIVERY: join(
                  agents,
                  scenario.revokeAtDelivery,
                ),
              }
            : {}),
        },
      },
    );
    const closed = once(child, "close");
    const limit = setTimeout(
      () => child.kill("SIGKILL"),
      scenario.effects ||
        scenario.skills ||
        scenario.web ||
        scenario.codeMode ||
        scenario.mcp
        ? 65_000
        : 40_000,
    );
    const lines = createInterface({ input: child.stdout });
    const send = (data: object): boolean =>
      child.stdin.write(JSON.stringify(data) + "\n");
    try {
      send({
        type: "prompt",
        id: "fixture",
        message: "Run the offline policy scenario.",
      });
      let done = false;
      let settled = 0;
      let cancelPrompts = 0;
      let cancelled = false;
      const cancel = (id: string) =>
        send({ type: "prompt", id, message: "/harmony secondary cancel" });
      const prompt = () =>
        send({ type: "prompt", message: "Continue the offline scenario." });
      const select = (modelId: string) =>
        send({
          type: "set_model",
          provider: "primary-fixture",
          modelId,
          id: modelId,
        });
      for await (const line of lines) {
        const event = parseRpcEvent(line);
        if (event?.type === "agent_settled") {
          settled++;
          if (!scenario.switchRecipient || settled === 3) {
            done = true;
            break;
          }
          if (settled === 2 && scenario.cancelAsOperator)
            cancel("decline-cancel");
          else select(settled === 1 ? "alternate" : "primary");
        }
        if (scenario.switchRecipient && event?.type === "response") {
          assert.equal(event.success, true);
          if (event.id === "alternate" || event.id === "effort") prompt();
          if (event.id === "primary")
            send({ type: "set_thinking_level", level: "low", id: "effort" });
          if (event.id === "decline-cancel") cancel("approve-cancel");
          if (event.id === "approve-cancel") select("primary");
        }
        if (event?.type !== "extension_ui_request") continue;
        if (event.method === "notify" && scenario.cancelAsOperator) {
          assert.match(line, /Secondary assignment cancelled\./u);
          cancelled = true;
          continue;
        }
        if (event.method === "confirm" && scenario.cancelAsOperator) {
          assert.match(line, /Cancel secondary assignment/u);
          assert.doesNotMatch(line, /Provide an isolated report/u);
          send({
            type: "extension_ui_response",
            id: event.id,
            confirmed: ++cancelPrompts === 2,
          });
          continue;
        }
        if (
          scenario.effects &&
          event.method === "notify" &&
          (line.includes("Applied the reviewed secondary patch") ||
            line.includes("The secondary patch is stale."))
        )
          continue;
        assert.equal(event.method, "select", line);
        assert.ok(event.id);
        const last = event.options?.at(-1);
        const option =
          (last === "Send this exact web request" &&
            scenario.web?.approve === false) ||
          (last === "Share this exact MCP text" &&
            scenario.mcp?.share === false)
            ? "Cancel"
            : last;
        assert.ok(
          option === "Next page" ||
            option === "Approve this delegation" ||
            (scenario.effects &&
              (option === "Run exactly this command" ||
                option === "Apply this exact secondary patch")) ||
            (scenario.skills && option === "Share this exact skill") ||
            (scenario.codeMode &&
              (option === "Run this exact script" ||
                option === "Share this exact text")) ||
            (scenario.web &&
              (option === "Send this exact web request" ||
                option === "Cancel")) ||
            (scenario.mcp &&
              (option === "List assigned MCP resources" ||
                option === "Read this MCP resource" ||
                option === "Share this exact MCP text" ||
                option === "Cancel")),
          line,
        );
        if (option === "Approve this delegation") approvals++;
        if (option === "Apply this exact secondary patch")
          await scenario.beforePatchApproval?.(cwd);
        if (option === "Share this exact skill")
          await scenario.beforeSkillApproval?.();
        if (option === "List assigned MCP resources")
          await scenario.mcp?.beforeList?.(agents);
        if (option === "Read this MCP resource")
          await scenario.mcp?.beforeRead?.(agents);
        if (option === "Run this exact script")
          await scenario.beforeCodeApproval?.(cwd);
        if (option === "Send this exact web request")
          await scenario.web?.beforeApproval?.();
        send({ type: "extension_ui_response", id: event.id, value: option });
      }
      if (failure) throw failure;
      assert.ok(
        done,
        `Pi did not settle (primary requests: ${phase}; worker requests: ${calls}; approvals: ${approvals})`,
      );
      assert.equal(phase, scenario.steps.length);
      assert.equal(cancelPrompts, scenario.cancelAsOperator ? 2 : 0);
      assert.equal(cancelled, scenario.cancelAsOperator === true);
    } finally {
      clearTimeout(limit);
      lines.close();
      child.stdin.end();
      const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
      await closed;
      clearTimeout(stop);
    }
    await scenario.verify?.(cwd, sessions);
    const journal = (await readdir(sessions)).find((name) =>
      name.endsWith(".jsonl"),
    );
    assert.ok(journal);
    return {
      approvals,
      calls,
      journal: await readFile(join(sessions, journal), "utf8"),
    };
  } finally {
    provider.close();
    provider.closeAllConnections();
    await rm(temp, { recursive: true, force: true });
  }
}
