import assert from "node:assert/strict";
import { test } from "bun:test";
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
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { testPng } from "../../fixtures/read/png.ts";

import { harmonyBin, piCli as cli } from "../../fixtures/paths.ts";
const note = "Harmony private fixture for the approved recipient only.";

test.skipIf(!cli)(
  "reviewed text, images and directory entries reach the selected provider but not history or a later provider",
  async () => {
    assert.ok(cli);
    const root = await mkdtemp(join(tmpdir(), "harmony-read-delivery-"));
    const sessions = join(root, "sessions");
    await mkdir(sessions);
    await mkdir(join(root, "directory"));
    const entry = "approved-directory-fixture.txt";
    await writeFile(join(root, "directory", entry), "irrelevant fixture");
    const png = testPng();
    let image: string | undefined;
    await writeFile(join(root, "report.txt"), note);
    await writeFile(join(root, "report.png"), png);
    let seen = 0;
    let failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        const request = Buffer.concat(await Array.fromAsync(req)).toString(
          "utf8",
        );
        const current = seen++;
        assert.equal(
          req.url,
          current < 4 ? "/one/v1/chat/completions" : "/two/v1/chat/completions",
        );
        assert.equal(
          request.includes(note),
          current === 1,
          `text at provider request ${current}`,
        );
        const received = /data:image\/png;base64,([A-Za-z0-9+/=]+)/u.exec(
          request,
        )?.[1];
        if (current === 2) {
          assert.ok(received);
          assert.notEqual(received, png.toString("base64"));
          const bytes = Buffer.from(received, "base64");
          assert.equal(bytes.readUInt32BE(16), 192);
          assert.equal(bytes.readUInt32BE(20), 128);
          image = received;
        } else
          assert.equal(
            received,
            undefined,
            `image at provider request ${current}`,
          );
        assert.equal(
          request.includes(entry),
          current === 3,
          "only one provider request receives the entry",
        );
        const tools = [
          {
            name: "harmony_read",
            arguments: JSON.stringify({ path: "report.txt", limit: 1 }),
          },
          {
            name: "harmony_view",
            arguments: JSON.stringify({ path: "report.png" }),
          },
          {
            name: "harmony_ls",
            arguments: JSON.stringify({ path: "directory", limit: 1 }),
          },
        ];
        const chunk = (delta: object, reason: string | null) =>
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "vision",
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          current < 3
            ? chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_receipt_${current}`,
                      type: "function",
                      function: tools[current],
                    },
                  ],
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
        res.writeHead(400);
        res.end("Fixture failed.");
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    const fixture = fileURLToPath(
      new URL("./delivery-wire-pi.ts", import.meta.url),
    );
    let dialogs = 0;
    try {
      let session: string | undefined;
      for (const mode of ["initial", "reopen"]) {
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
            "-e",
            fixture,
            "--session-dir",
            sessions,
            "--provider",
            mode === "initial" ? "harmony-one" : "harmony-two",
            "--model",
            "vision",
            ...(session ? ["--session", session] : []),
          ],
          {
            cwd: root,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              HOME: root,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: harmonyBin,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                rules: [
                  { action: "read", resource: "report.txt", effect: "ask" },
                  { action: "view", resource: "report.png", effect: "ask" },
                  { action: "discover", resource: "directory", effect: "ask" },
                ],
              }),
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${port}`,
            },
          },
        );
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
        const lines = createInterface({ input: child.stdout });
        const send = (event: object) =>
          child.stdin.write(JSON.stringify(event) + "\n");
        try {
          send({
            type: "prompt",
            id: mode,
            message: "Run the offline fixture.",
          });
          let settled = false;
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (!event) continue;
            if (event.type === "agent_settled") {
              settled = true;
              break;
            }
            if (
              event.type !== "extension_ui_request" ||
              event.method !== "select"
            )
              continue;
            assert.equal(mode, "initial");
            assert.equal(event.timeout, undefined);
            assert.ok(event.id && event.options);
            let value: string | undefined;
            assert.ok(
              !JSON.stringify(event).includes(entry),
              "review must not disclose entries",
            );
            if (event.options.includes("Next page")) value = "Next page";
            else {
              dialogs++;
              value = event.options.find((option: string) =>
                option.endsWith("once"),
              );
              assert.ok(value);
            }
            assert.ok(value);
            send({ type: "extension_ui_response", id: event.id, value });
          }
          if (failure) throw failure;
          assert.ok(settled);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 2000);
          await closed;
          clearTimeout(stop);
        }
        const files = (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        );
        assert.equal(files.length, 1);
        const [saved] = files;
        assert.ok(saved);
        session = join(sessions, saved);
        const transcript = await readFile(session, "utf8");
        assert.ok(transcript.includes("file content was not retained"));
        assert.ok(
          transcript.includes("approved directory entries were not retained"),
        );
        assert.ok(
          image,
          "The approved recipient must receive the prepared image",
        );
        assert.ok(
          !transcript.includes(note) &&
            !transcript.includes(image) &&
            !transcript.includes(entry),
        );
      }
      assert.equal(dialogs, 3);
      assert.equal(seen, 5);
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  },
  37_000,
);
