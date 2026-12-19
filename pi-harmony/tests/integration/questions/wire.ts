import assert from "node:assert/strict";
import { test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { checked } from "../../fixtures/pi.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

import { harmonyBin, piCli as cli } from "../../fixtures/paths.ts";
const args = {
  questions: [
    {
      id: "themes",
      header: "Themes",
      question: "Which themes?",
      multiple: true,
      options: [
        { id: "blue", label: "Blue", description: "Cool tone" },
        { id: "red", label: "Red" },
      ],
    },
    { id: "note", header: "Note", question: "What note?" },
  ],
};
const answers = [
  { questionId: "themes", optionIds: ["blue", "red"] },
  { questionId: "note", optionIds: [], text: "Edited note" },
];

const Payload = Type.Object({
  model: Type.String(),
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Optional(Type.Unknown()),
    }),
  ),
});
const Event = Type.Object({ type: Type.String() });
const Dialog = Type.Object({
  type: Type.Literal("extension_ui_request"),
  id: Type.String(),
  method: Type.String(),
  title: Type.Optional(Type.String()),
  options: Type.Optional(Type.Array(Type.String())),
  timeout: Type.Optional(Type.Unknown()),
});

test.skipIf(!cli)(
  "Pi rejects mixed calls, waits for separate approval and sends only the reviewed questionnaire",
  async () => {
    assert.ok(cli);
    let advances = 0;
    let failure: unknown;
    const provider = createServer(async (req, res) => {
      try {
        const payload = checked(
          Payload,
          JSON.parse(
            Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
          ),
        );
        const call = (index: number, name: string, values: object) => ({
          index,
          id: `call_${advances}_${index}`,
          type: "function",
          function: { name, arguments: JSON.stringify(values) },
        });
        const current = advances++;
        const tools = payload.messages.filter(
          (message: { role: string }) => message.role === "tool",
        );
        if (current === 1) {
          assert.equal(tools.length, 2);
          assert.ok(
            tools.every((item: unknown) =>
              JSON.stringify(item).includes("single top-level tool call"),
            ),
          );
        }
        if (current === 2) {
          const content = tools.at(-1)?.content;
          assert.ok(typeof content === "string");
          assert.deepEqual(JSON.parse(content), {
            status: "answered",
            answers,
          });
        }
        if (current > 2) throw new Error("Unexpected continuation");
        const chunk = (delta: object, reason: string | null) =>
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: payload.model,
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`;
        const question = call(0, "harmony_ask_question", args);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          current < 2
            ? chunk(
                {
                  role: "assistant",
                  tool_calls:
                    current === 0
                      ? [question, call(1, "fixture_marker", {})]
                      : [question],
                },
                null,
              ) +
                chunk({}, "tool_calls") +
                "data: [DONE]\n\n"
            : chunk({ role: "assistant", content: "Verified." }, null) +
                chunk({}, "stop") +
                "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(500).end("Fixture failed.");
      }
    });
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    const addr = provider.address();
    assert.ok(addr && typeof addr !== "string");
    const home = await mkdtemp(join(tmpdir(), "harmony-question-wire-"));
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
        "--no-session",
        "-e",
        fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
        "--provider",
        "harmony-question-fixture",
        "--model",
        "fixture",
      ],
      {
        cwd: home,
        stdio: ["pipe", "pipe", "inherit"],
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "dumb",
          PI_OFFLINE: "1",
          HARMONY_BIN: harmonyBin,
          HARMONY_PERMISSION_RULES: JSON.stringify({
            rules: [
              { action: "question", resource: "operator", effect: "ask" },
            ],
          }),
          HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${addr.port}/v1`,
        },
      },
    );
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const send = (event: object) =>
      child.stdin.write(JSON.stringify(event) + "\n");
    let dialog = 0;
    let oldId: string | undefined;
    let settled = false;
    try {
      send({
        type: "prompt",
        id: "fixture",
        message: "Run the offline fixture.",
      });
      for await (const line of lines) {
        assert.notEqual(line, "FIXTURE_SIBLING_EXECUTED");
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        if (!Value.Check(Event, raw)) continue;
        if (raw.type === "agent_settled") {
          settled = true;
          break;
        }
        if (raw.type !== "extension_ui_request") continue;
        const event = checked(Dialog, raw);
        if (!["select", "input", "confirm"].includes(event.method)) continue;
        const options = event.options ?? [];
        const title = event.title ?? "";
        assert.equal(event.timeout, undefined);
        assert.equal(advances, 2);
        const reply = (response: object) =>
          send({ type: "extension_ui_response", id: event.id, ...response });
        switch (dialog++) {
          case 0:
            assert.equal(event.method, "confirm");
            await pause(100);
            assert.equal(advances, 2);
            oldId = event.id;
            reply({ confirmed: true });
            break;
          case 1:
            assert.equal(event.method, "select");
            assert.ok(oldId);
            send({ type: "extension_ui_response", id: oldId, confirmed: true });
            reply({
              value: options.find((v) => v.includes("Blue · Cool tone")),
            });
            break;
          case 2:
            reply({ value: options.find((v) => v.includes("Red")) });
            break;
          case 3:
            reply({ value: "Next" });
            break;
          case 4:
            reply({ value: "Type your own answer" });
            break;
          case 5:
            assert.equal(event.method, "input");
            reply({ value: "Custom note" });
            break;
          case 6:
            reply({ value: "Previous question" });
            break;
          case 7:
            assert.equal(options.filter((v) => v.startsWith("[x]")).length, 2);
            reply({ value: "Next" });
            break;
          case 8:
            assert.match(title, /Typed: Custom note/);
            reply({ value: "Next" });
            break;
          case 9:
            assert.match(title, /Review answers/);
            await pause(100);
            assert.equal(advances, 2);
            reply({ value: "Edit 2: Note" });
            break;
          case 10:
            assert.match(title, /Typed: Custom note/);
            assert.ok(!options.includes("Previous question"));
            reply({ value: "Type your own answer" });
            break;
          case 11:
            assert.equal(event.method, "input");
            reply({ value: "Edited note" });
            break;
          case 12:
            reply({ value: "Next" });
            break;
          case 13:
            assert.match(title, /Review answers[\s\S]*Edited note/);
            reply({ value: "Send answers" });
            break;
          default:
            throw new Error("Unexpected dialog");
        }
      }
      if (failure) throw failure;
      assert.ok(settled);
      assert.equal(dialog, 14);
      assert.equal(advances, 3);
    } finally {
      clearTimeout(watchdog);
      lines.close();
      child.stdin.end();
      const finishAssert = setTimeout(() => child.kill("SIGKILL"), 2000);
      await closed;
      clearTimeout(finishAssert);
      provider.close();
      provider.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  22_000,
);
