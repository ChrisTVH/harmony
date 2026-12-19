import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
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

const Wire = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});
const script = [
  "const results = await Promise.all([",
  'tools.harmony_script_read({path:"public.txt"}), tools.harmony_status({}),',
  'tools.harmony_find({pattern:"public.txt"}), tools.harmony_script_list({path:"."})]);',
  "const refusals = await Promise.allSettled([",
  'tools.harmony_script_read({path:"review.txt"}), tools.harmony_script_read({path:"denied.txt"}),',
  "Promise.resolve().then(()=>tools.harmony_exec_command({})),",
  "Promise.resolve().then(()=>tools.harmony_delegate({})), Promise.resolve().then(()=>tools.harmony_apply_patch({}))]);",
  'const catalog = await describeTool("harmony_script_read");',
  'store("this-run", 1);',
  'return {read:results[0].includes("public-fixture"), backend:JSON.parse(results[1]).ready,',
  'find:results[2].includes("public.txt"), list:results[3].includes("public.txt"), catalogue:!!catalog, models:typeof models,',
  'blocked:refusals.filter(x=>x.status==="rejected").length};',
].join("\n");

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi runs the opt-in Harmony script with the original resource policy and no approval channel",
  async () => {
    assert.ok(piCli);
    const sandbox = await mkdtemp(join(tmpdir(), "harmony-code-mode-"));
    const cwd = join(sandbox, "project");
    const home = join(sandbox, "home");
    const sessions = join(sandbox, "sessions");
    let step = 0;
    let active = true;
    let statusOnly = false;
    let replMode = false;
    let failure: unknown;
    let background: "explicit" | "timeout" | undefined;
    let retrieved = false;
    let requested = false;
    let jobId: string | undefined;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.url, "/primary/chat/completions");
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        assert.doesNotMatch(
          raw,
          /REVIEWED-FIXTURE-BYTES|DENIED-FIXTURE-BYTES/u,
        );
        const wire = checked(Wire, JSON.parse(raw));
        const tools = wire.tools?.map((item) => item.function.name) ?? [];
        assert.equal(tools.includes("harmony_execute"), active);
        assert.ok(
          !tools.includes("harmony_script_read") &&
            !tools.includes("harmony_script_list") &&
            !tools.includes("codemode"),
        );
        let code: string | undefined;
        let jobRequest: string | undefined;
        if (replMode) {
          if (step === 0)
            code = '// @options: {"repl":true}\nstore("count", 8);';
          if (step === 1)
            code =
              '// @options: {"repl":true}\nreturn { count: load("count"), tools: ALL_TOOLS.length };';
          if (step === 2)
            assert.match(
              checked(Type.String(), wire.messages.at(-1)?.content),
              /"count":8,"tools":0/u,
            );
        } else if (background) {
          if (step === 0) {
            const options =
              background === "explicit" ? { background: true } : { timeout: 1 };
            code =
              "// @options: " +
              JSON.stringify(options) +
              '\nreturn await tools.harmony_script_read({path:"background.txt"});';
          } else {
            const newest = wire.messages.at(-1)?.content;
            const content =
              typeof newest === "string" ? newest : JSON.stringify(newest);
            const receipt = /"id":"([0-9a-f-]+)","state":"running"/u.exec(
              raw.replaceAll('\\"', '"'),
            );
            if (receipt?.[1]) jobId ??= receipt[1];
            if (requested) {
              assert.match(content ?? "", /DETACHED_RESULT_PROOF/u);
              assert.match(content ?? "", /completed/u);
              retrieved = true;
            } else {
              assert.doesNotMatch(raw, /DETACHED_RESULT_PROOF/u);
              if (raw.includes("completed. Retrieve its result")) {
                assert.ok(jobId && raw.includes(jobId + " completed"));
                jobRequest = jobId;
                requested = true;
              }
            }
          }
        } else {
          if (active && step === 0)
            code = statusOnly
              ? 'const [status] = await Promise.allSettled([tools.harmony_status({})]); return { tools: ALL_TOOLS.map(tool => tool.name), blocked: status.status === "rejected" };'
              : script;
          if (active && statusOnly && step === 1) {
            const result = checked(
              Type.String(),
              wire.messages.at(-1)?.content,
            );
            assert.match(result, /\["harmony_status"\],"blocked":true/u);
            assert.doesNotMatch(
              result,
              /harmony_script_read|harmony_script_list/u,
            );
          }
          if (active && !statusOnly && step === 1) {
            assert.match(
              checked(Type.String(), wire.messages.at(-1)?.content),
              /"read":true,"backend":true,"find":true,"list":true,"catalogue":true,"models":"undefined","blocked":5/u,
            );
            code = 'return { persisted: load("this-run") !== undefined };';
          }
          if (active && step === 2)
            assert.match(
              checked(Type.String(), wire.messages.at(-1)?.content),
              /"persisted":false/u,
            );
        }
        step++;
        const frame = (delta: object, finish: string | null): string =>
          "data: " +
          JSON.stringify({
            id: "codemode-fixture",
            object: "chat.completion.chunk",
            model: wire.model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n";
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
          (code === undefined && jobRequest === undefined
            ? frame({ role: "assistant", content: "Done." }, null) +
              frame({}, "stop")
            : frame(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "script-" + step,
                      type: "function",
                      function: jobRequest
                        ? {
                            name: "harmony_code_job",
                            arguments: JSON.stringify({ id: jobRequest }),
                          }
                        : {
                            name: "harmony_execute",
                            arguments: JSON.stringify({ code }),
                          },
                    },
                  ],
                },
                null,
              ) + frame({}, "tool_calls")) + "data: [DONE]\n\n",
        );
      } catch (error) {
        failure ??= error;
        res.writeHead(400).end();
      }
    });
    try {
      await Promise.all([
        mkdir(cwd),
        mkdir(home),
        mkdir(sessions, { mode: 0o700 }),
      ]);
      for (const [name, value] of Object.entries({
        "public.txt": "public-fixture",
        "review.txt": "REVIEWED-FIXTURE-BYTES",
        "denied.txt": "DENIED-FIXTURE-BYTES",
        "background.txt": "DETACHED_RESULT_PROOF",
      })) {
        await writeFile(join(cwd, name), value);
      }
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = "http://127.0.0.1:" + address.port;
      async function run(
        enabled: boolean,
        limited = false,
        job?: "explicit" | "timeout",
        repl = false,
      ): Promise<void> {
        assert.ok(piCli);
        active = enabled;
        statusOnly = limited;
        replMode = repl;
        background = job;
        requested = false;
        retrieved = false;
        jobId = undefined;
        step = 0;
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-skills",
            "--no-context-files",
            "--session-dir",
            sessions,
            "-e",
            fileURLToPath(new URL("../agents/roles-pi.ts", import.meta.url)),
            "--provider",
            "roles-primary",
            "--model",
            "native",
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
              HARMONY_CODEMODE: enabled ? "1" : "0",
              HARMONY_CODEMODE_REPL: repl ? "1" : "0",
              HARMONY_READ_ROOT: cwd,
              HARMONY_ROLES_FIXTURE_ORIGIN: origin,
              HARMONY_FIXTURE_BLOCK_NESTED_STATUS: limited ? "1" : "0",
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "scripts",
                ...(!limited
                  ? {
                      saved: [
                        {
                          project: cwd,
                          profile: "scripts",
                          action: "read",
                          resource: "review.txt",
                        },
                      ],
                    }
                  : {}),
                profiles: {
                  scripts: [
                    { action: "status", resource: "*", effect: "allow" },
                    ...(!limited
                      ? [
                          {
                            action: "discover",
                            resource: "*",
                            effect: "allow",
                          },
                          { action: "read", resource: "*", effect: "allow" },
                          {
                            action: "read",
                            resource: "review.txt",
                            effect: "ask",
                          },
                          {
                            action: "read",
                            resource: "denied.txt",
                            effect: "deny",
                          },
                        ]
                      : []),
                  ],
                },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 25_000);
        const lines = createInterface({ input: child.stdout });
        let settled = false;
        try {
          child.stdin.write(
            JSON.stringify({ type: "prompt", message: "Run the fixture." }) +
              "\n",
          );
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "extension_ui_request")
              assert.equal(event.method, "notify");
            if (
              event?.type === "agent_settled" &&
              (!job || retrieved || failure)
            ) {
              settled = true;
              break;
            }
          }
          if (failure) throw failure;
          assert.ok(settled);
          if (job) assert.ok(retrieved);
          else assert.equal(step, enabled ? (limited ? 2 : 3) : 1);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
      }
      await run(true);
      await run(false);
      await run(true, true);
      await run(true, false, "timeout");
      await run(true, false, "explicit");
      await run(true, false, undefined, true);
      for (const file of (await readdir(sessions)).filter((name) =>
        name.endsWith(".jsonl"),
      )) {
        assert.doesNotMatch(
          await readFile(join(sessions, file), "utf8"),
          /"customType":"codemode-store"|REVIEWED-FIXTURE-BYTES|DENIED-FIXTURE-BYTES/u,
        );
      }
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(sandbox, { recursive: true, force: true });
    }
  },
  110_000,
);
