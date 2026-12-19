import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { piCli } from "../../fixtures/paths.ts";

const ESC = "\x1b";

for (const { redacted, useTool, codex, setupOnly, reference } of [
  { redacted: false, useTool: false },
  { redacted: false, useTool: true },
  { redacted: true, useTool: true },
  { redacted: false, useTool: false, setupOnly: true },
  { redacted: false, useTool: false, reference: true },
  { redacted: false, useTool: true, codex: true },
])
  test.skipIf(!piCli || process.platform !== "linux")(
    codex
      ? "Pi names a Codex session with native MCP after parallel tool rounds"
      : reference
        ? "Pi titles the first reference turn using prose only"
        : setupOnly
          ? "An external before-agent setup hook prevents a separate title request"
          : redacted
            ? "A native provider filter never leaks removed text to a title request"
            : useTool
              ? "Pi names a session after the first turn calls a tool"
              : "Pi saves a new session opening time and title after its first prompt",
    async () => {
      assert.ok(piCli);
      const home = await mkdtemp(join(tmpdir(), "harmony-title-"));
      const project = join(home, "project");
      const sessions = join(home, ".pi", "harmony", "sessions");
      await mkdir(project);
      await mkdir(sessions, { recursive: true, mode: 0o700 });
      const agentDir = join(home, "agent");
      await mkdir(agentDir);
      await writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({ transport: "sse" }),
      );
      const requests: {
        model: string;
        messages: { role: string; content: unknown }[];
        input?: {
          type?: string;
          role?: string;
          content?: { type: string; text: string }[];
          call_id?: string;
        }[];
        instructions?: string;
        tools?: unknown[];
      }[] = [];
      const topic = "Plan de migración";
      const prompt =
        "Prepara un plan de migración." + (redacted ? " SYNTHETIC_MARKER" : "");
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body = (
            req.headers.get("content-encoding") === "zstd"
              ? JSON.parse(
                  zstdDecompressSync(
                    Buffer.from(await req.arrayBuffer()),
                  ).toString("utf8"),
                )
              : await req.json()
          ) as (typeof requests)[number];
          requests.push(body);
          if (codex) {
            assert.equal(new URL(req.url).pathname, "/codex/responses");
            const round = requests.length - 1;
            const count = [4, 6, 6][round] ?? 0;
            const named =
              body.instructions?.includes("Give this session") ||
              body.input?.some(
                (item) =>
                  (item.role === "system" || item.role === "developer") &&
                  JSON.stringify(item.content).includes("Give this session"),
              );
            const items = count
              ? Array.from({ length: count }, (_, i) => ({
                  type: "function_call",
                  id: `fc_${round}_${i}`,
                  call_id: `call_${round}_${i}`,
                  name: "title_fixture_tool",
                  arguments: "{}",
                }))
              : [
                  {
                    type: "message",
                    id: `msg_${round}`,
                    role: "assistant",
                    content: [
                      {
                        type: "output_text",
                        text: named ? topic : "Respuesta de prueba",
                      },
                    ],
                  },
                ];
            const events = [
              ...items.flatMap((item, output_index) => [
                { type: "response.output_item.added", output_index, item },
                { type: "response.output_item.done", output_index, item },
              ]),
              {
                type: "response.completed",
                response: {
                  id: `resp_${round}`,
                  status: "completed",
                  output: items,
                },
              },
            ];
            return new Response(
              events
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          const title = JSON.stringify(body.messages[0]?.content).includes(
            "Give this session",
          );
          const chunk = (delta: object, finish_reason: string | null) =>
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            });
          const firstToolRequest = useTool && !title && requests.length === 1;
          const delta = firstToolRequest
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_title_fixture",
                    type: "function",
                    function: { name: "title_fixture_tool", arguments: "{}" },
                  },
                ],
              }
            : {
                role: "assistant",
                content: title ? topic : "Respuesta de prueba",
              };
          return new Response(
            `data: ${chunk(delta, null)}\n\ndata: ${chunk({}, firstToolRequest ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      let screen = "";
      await using terminal = new Bun.Terminal({
        cols: 108,
        rows: 29,
        data(_terminal, bytes) {
          screen += Buffer.from(bytes).toString("utf8");
        },
      });
      const launchTime = Date.now();
      const child = Bun.spawn(
        [
          process.execPath,
          piCli,
          "--agent-dir",
          agentDir,
          "--session-dir",
          sessions,
          "--no-extensions",
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--tui-mode",
          "fullscreen",
          "--provider",
          "title-fixture",
          "--model",
          "fixture",
          "-e",
          "builtin:mcp",
          "-e",
          "builtin:codemode",
          "-e",
          fileURLToPath(new URL("./title-pi.ts", import.meta.url)),
          ...(redacted || setupOnly
            ? [
                "-e",
                fileURLToPath(new URL("./title-filter-pi.ts", import.meta.url)),
              ]
            : []),
        ],
        {
          cwd: project,
          terminal,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "xterm-256color",
            PI_OFFLINE: "1",
            HARMONY_REQUIRE_READ_ROOT: "1",
            HARMONY_PRIMARY_AGENT: "harmony",
            TITLE_FIXTURE_URL: server.url.href,
            TITLE_FIXTURE_CODEX: codex ? "1" : "0",
            TITLE_FIXTURE_SETUP_ONLY: setupOnly ? "1" : "0",
            TITLE_FIXTURE_REFERENCE: reference ? "1" : "0",
          },
        },
      );
      try {
        const waitFor = async (predicate: () => boolean, timeout = 10_000) => {
          const until = performance.now() + timeout;
          while (
            !predicate() &&
            child.exitCode === null &&
            performance.now() < until
          )
            await Bun.sleep(25);
          assert.ok(
            predicate(),
            `Output tail: ${JSON.stringify(screen.slice(-1600))}; requests: ${requests.length}`,
          );
        };
        await waitFor(() => screen.includes("TITLE_FIXTURE_READY"), 30_000);
        if (codex) assert.match(screen, /TITLE_FIXTURE_MCP/u);
        assert.deepEqual(await readdir(sessions), []);
        await Bun.sleep(40);
        const sentAt = Date.now();
        terminal.write(
          prompt + (reference ? " ⟦synthetic-reference⟧" : "") + "\r",
        );
        if (redacted || setupOnly) {
          await waitFor(() => screen.includes("Respuesta de prueba"));
          await Bun.sleep(100);
          assert.equal(requests.length, useTool ? 2 : 1);
          assert.equal(requests.at(-1)!.messages.at(-1)?.role, "user");
          if (setupOnly)
            assert.ok(
              JSON.stringify(requests[0]!.messages.at(-1)?.content).includes(
                prompt,
              ),
            );
          assert.ok(!JSON.stringify(requests).includes("SYNTHETIC_MARKER"));
          return;
        }
        await waitFor(() =>
          /Project: project\s+·\s+Session: Plan de migración/u.test(
            screen.replace(
              new RegExp(String.raw`${ESC}\[[0-?]*[ -/]*[@-~]`, "gu"),
              "",
            ),
          ),
        );
        assert.equal(requests.length, codex ? 5 : useTool ? 3 : 2);
        if (codex) {
          for (const [round, count] of [4, 6, 6].entries()) {
            assert.deepEqual(
              requests[round + 1]!.input?.slice(-count).map((item) => [
                item.type,
                item.call_id,
              ]),
              Array.from({ length: count }, (_, i) => [
                "function_call_output",
                `call_${round}_${i}`,
              ]),
            );
          }
        } else if (useTool)
          assert.match(
            JSON.stringify(requests[1]!.messages.at(-1)),
            /Attached image\(s\) from tool result:/u,
          );
        const titleRequest = requests.at(-1)!;
        if (codex) {
          const user = titleRequest.input?.filter(
            (item) => item.role !== "system" && item.role !== "developer",
          );
          assert.deepEqual(
            user?.map((item) => item.role),
            ["user"],
          );
          assert.equal(
            user?.[0]?.content?.[0]?.text,
            JSON.stringify({ request: prompt }),
          );
        } else {
          assert.deepEqual(
            titleRequest.messages.map((message) => message.role),
            ["system", "user"],
          );
          assert.equal(
            titleRequest.messages[1]!.content,
            JSON.stringify({ request: prompt }),
          );
        }
        if (reference) {
          assert.match(
            JSON.stringify(requests[0]!.messages.at(-1)),
            /private\/synthetic-reference\.md/u,
          );
          assert.doesNotMatch(
            JSON.stringify(titleRequest),
            /synthetic-reference/u,
          );
        }
        assert.ok(!titleRequest.tools?.length);
        assert.doesNotMatch(
          JSON.stringify(titleRequest),
          /SYNTHETIC_TOOL_OUTPUT|data:image/u,
        );
        const log = (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        );
        assert.equal(log.length, 1);
        const metaDir = join(sessions, ".library");
        const opens = (await readdir(metaDir)).filter((name) =>
          name.startsWith("open-"),
        );
        assert.equal(opens.length, 1);
        const { lastOpened } = JSON.parse(
          await readFile(join(metaDir, opens[0]!), "utf8"),
        );
        assert.ok(lastOpened >= launchTime && lastOpened < sentAt);
        const entries = (await readFile(join(sessions, log[0]!), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(entries[0].type, "session");
        assert.match(entries[0].id, /^[0-9a-f-]+$/u);
        assert.equal(
          entries.filter((entry) => entry.type === "session_info").at(-1)?.name,
          topic,
        );
        assert.equal(
          entries.filter(
            (entry) =>
              entry.type === "message" && entry.message.role === "user",
          ).length,
          1,
        );
      } finally {
        if (child.exitCode === null) {
          terminal.write("\x04");
          await Promise.race([child.exited, Bun.sleep(750)]);
          if (child.exitCode === null) child.kill();
        }
        await child.exited;
        server.stop(true);
        await rm(home, { recursive: true, force: true });
      }
    },
    45_000,
  );
