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
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { MemoryClient } from "../../../src/memory/client.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Memory is disclosed only after opt-in; loads one topic without journaling its values",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-memory-wire-"));
    const home = join(dir, "home");
    const cwd = join(dir, "project");
    const sessions = join(dir, "sessions");
    const preferences = join(home, ".pi/harmony/preferences.toml");
    await Promise.all([
      mkdir(cwd),
      mkdir(sessions),
      mkdir(join(home, ".pi/harmony"), { recursive: true, mode: 0o700 }),
    ]);
    const memory = new MemoryClient(harmonyBin, home);
    let phase = 0;
    let failure: unknown;
    const provider = createServer(async (request, response) => {
      try {
        const body = Buffer.concat(await Array.fromAsync(request)).toString(
          "utf8",
        );
        assert.doesNotMatch(
          body,
          /DRAFT-SYNTHETIC-PRIVATE|DRAFT-PROJECT-DOCUMENT-FIXTURE|I prefer official documentation first/,
        );
        const current = phase++;
        if (current === 0) {
          assert.match(body, /\[stated\] language = es/);
          assert.match(body, /Do not bring up sensitive or difficult details/);
          assert.match(body, /memory\/writing: Writing format and examples/);
          assert.match(body, /Eligible for this request: writing/);
          assert.doesNotMatch(body, /\[stated\] writing-examples = several/);
        } else if (current === 1) {
          assert.match(body, /writing-examples several/);
          assert.doesNotMatch(body, /reference-order official-first/);
        } else if (current === 2 || current === 3) {
          assert.match(body, /\[stated\] language = es/);
          assert.match(body, /memory\/writing: Writing format and examples/);
          assert.match(body, /No topic matches this request/);
          assert.doesNotMatch(body, /\[stated\] writing-examples = several/);
          if (current === 3) {
            assert.match(body, /topic is not eligible for the current request/);
            assert.match(body, /Remember: language=ja/);
          }
        } else if (current === 6) {
          assert.match(
            body,
            /\[stated\] language = es/,
            "the next prompt keeps the earlier session grant",
          );
          assert.match(body, /No topic matches this request/);
        } else {
          assert.doesNotMatch(
            body,
            /\[stated\] (?:language|writing-examples)|memory\/writing: Writing format and examples/,
          );
          if (current === 5 || current === 8 || current === 11)
            assert.match(body, /Memory needs an authorized primary session/);
        }
        const frame = (delta: object, reason: string | null) =>
          "data: " +
          JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason: reason }],
          }) +
          "\n\n";
        const usesMemory =
          current === 0 ||
          current === 2 ||
          current === 4 ||
          current === 7 ||
          current === 10;
        const call = usesMemory
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "memory-read-" + current,
                  type: "function",
                  function: {
                    name: "harmony_memory",
                    arguments:
                      current === 0
                        ? '{"query":"redacción exam*"}'
                        : '{"topic":"writing"}',
                  },
                },
                ...(current === 2
                  ? [
                      {
                        index: 1,
                        id: "source-fixture",
                        type: "function",
                        function: {
                          name: "fixture_memory_source",
                          arguments: "{}",
                        },
                      },
                    ]
                  : []),
              ],
            }
          : {
              role: "assistant",
              content:
                current === 3
                  ? "Remember: coding-explanation=summary"
                  : "Verified.",
            };
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(
          frame(call, null) +
            frame({}, usesMemory ? "tool_calls" : "stop") +
            "data: [DONE]\n\n",
        );
      } catch (error) {
        failure ??= error;
        response.writeHead(500).end();
      }
    });
    try {
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
      assert.ok(address && typeof address === "object");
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
          "--no-prompt-templates",
          "--session-dir",
          sessions,
          "-e",
          fileURLToPath(new URL("./pilot-pi.ts", import.meta.url)),
          "--provider",
          "memory-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            PATH: process.env.PATH,
            HOME: home,
            TERM: "dumb",
            PI_OFFLINE: "1",
            HARMONY_BIN: harmonyBin,
            HARMONY_PRIMARY_AGENT: "harmony",
            HARMONY_READ_ROOT: cwd,
            HARMONY_PERMISSION_RULES:
              '{"profile":"memory-fixture","profiles":{"memory-fixture":[]}}',
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
          },
        },
      );
      const closed = once(child, "close");
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const lines = createInterface({ input: child.stdout });
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      const ask = (id: string, message: string) =>
        send({ id, type: "prompt", message });
      let promptNumber = 0;
      let reviewed = 0;
      let sawTopic = false;
      let sawCompaction = false;
      let sawSearch = false;
      let sawDisabled = false;
      let sawToggleOff = false;
      const notices: string[] = [];
      let done = false;
      try {
        ask("set-language", "/harmony memory set language=es");
        for await (const line of lines) {
          if (failure) throw failure;
          const event = parseRpcEvent(line);
          if (
            event?.type === "extension_ui_request" &&
            event.method === "input" &&
            event.id
          ) {
            if (line.includes("Search local Memory")) {
              assert.equal(phase, 0);
              send({
                type: "extension_ui_response",
                id: event.id,
                value: "redacción exam*",
              });
              continue;
            }
            assert.match(line, /Memory draft/);
            assert.equal(
              phase,
              0,
              "the local draft must not start a model turn",
            );
            send({
              type: "extension_ui_response",
              id: event.id,
              value: [
                "I prefer official documentation first.",
                "Recuerda: review-order=file-by-file",
                "Remember: health=DRAFT-SYNTHETIC-PRIVATE",
                "Project note: DRAFT-PROJECT-DOCUMENT-FIXTURE",
                "> Remember: writing-format=prose",
                "    Remember: test-scope=full-suite",
              ].join("\n"),
            });
          }
          if (
            event?.type === "extension_ui_request" &&
            event.method === "select" &&
            event.id
          ) {
            const selected = event.options?.at(-1);
            assert.ok(
              selected &&
                [
                  "Next page",
                  "Save preference",
                  "Enable for this session",
                  "Save stated preferences",
                  "Save my stated preferences",
                ].includes(selected),
            );
            if (selected === "Save my stated preferences") {
              assert.equal(phase, 0);
              assert.equal(await memory.inspect("reference-order"), null);
              assert.doesNotMatch(
                line,
                /DRAFT-SYNTHETIC-PRIVATE|DRAFT-PROJECT-DOCUMENT-FIXTURE/,
              );
            }
            if (selected === "Save stated preferences") {
              reviewed++;
              if (reviewed === 1) {
                assert.equal(
                  await memory.inspect("detail"),
                  null,
                  "do not save before review",
                );
                assert.equal(
                  await memory.inspect("writing-format"),
                  null,
                  "the entire batch waits for consent",
                );
                assert.ok(phase >= 4, "wait until after the provider's reply");
              }
              assert.doesNotMatch(line, /SYNTHETIC-PRIVATE/);
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value:
                selected === "Save stated preferences" && reviewed === 2
                  ? "Cancel"
                  : selected,
            });
          }
          if (
            event?.type === "extension_ui_request" &&
            event.method === "notify" &&
            line.includes("memory/writing")
          ) {
            assert.match(line, /Aliases: prose, redaccion/);
            assert.match(line, /pi-operator/);
            sawTopic = true;
          }
          if (
            event?.type === "extension_ui_request" &&
            event.method === "notify" &&
            line.includes("Memory topic indexes are current")
          ) {
            sawCompaction = true;
          }
          if (
            event?.type === "extension_ui_request" &&
            event.method === "notify"
          ) {
            if (
              line.includes("Writing ·") &&
              line.includes("writing-examples several")
            )
              sawSearch = true;
            if (line.includes("Memory is disabled in Harmony preferences."))
              sawDisabled = true;
            if (line.includes("Harmony Memory disabled for this session."))
              sawToggleOff = true;
            if (line.includes("Sensitive details are not saved in Memory."))
              notices.push("en");
            if (line.includes("Los datos sensibles no se guardan en Memory."))
              notices.push("es");
            assert.doesNotMatch(line, /SYNTHETIC-PRIVATE/);
          }
          if (event?.type === "response") {
            assert.ok(event.success, event.error);
            if (event.id === "set-language")
              ask(
                "set-writing",
                "/harmony memory set writing-examples=several",
              );
            if (event.id === "set-writing")
              ask("topic", "/harmony memory topic prose");
            if (event.id === "topic") ask("search", "/harmony memory search");
            if (event.id === "search")
              ask("compact", "/harmony memory compact");
            if (event.id === "compact") ask("draft", "/harmony memory draft");
            if (event.id === "draft") {
              assert.equal(
                (await memory.inspect("reference-order"))?.source,
                "pi-draft",
              );
              assert.equal(await memory.inspect("test-scope"), null);
              ask("enable", "/harmony memory toggle");
            }
            if (event.id === "enable")
              ask("model", "What writing guidance applies?");
            if (event.id === "toggle-off") {
              assert.ok(
                sawToggleOff,
                "the toggle revokes an active grant without requesting enable consent",
              );
              ask("toggle-on", "/harmony memory toggle");
            }
            if (event.id === "toggle-on") {
              await writeFile(
                preferences,
                "version = 1\n[features]\nmemory = false\n",
                { mode: 0o600 },
              );
              ask("reload-off", "/harmony preferences reload");
            }
            if (event.id === "reload-off")
              ask("show-off", "/harmony memory show");
            if (event.id === "show-off")
              ask("model-off", "Remember: detail=detailed");
            if (event.id === "reload-on")
              ask("requires-consent", "What writing guidance applies?");
            if (event.id === "disable")
              ask(
                "after-disable",
                [
                  "Reply without optional memory.",
                  "Recuerda que prefiero respuestas breves.",
                  "Remember: writing-format=bullets",
                  "Recuerda que prefiero pruebas dirigidas.",
                  "Remember that I prefer blocking findings first.",
                  "Recuerda: salud=SYNTHETIC-PRIVATE",
                  "Remember: religion=SYNTHETIC-PRIVATE",
                ].join("\n"),
              );
          }
          if (event?.type === "agent_settled") {
            if (++promptNumber === 1)
              ask(
                "unrelated",
                "Count the characters in this quote:\n> writing documentation",
              );
            else if (promptNumber === 2)
              ask(
                "skip",
                "Sin Memory: What writing guidance applies?\nRemember: coding-explanation=summary",
              );
            else if (promptNumber === 3) ask("resume", "What is 2 plus 2?");
            else if (promptNumber === 4)
              ask("toggle-off", "/harmony memory toggle");
            else if (promptNumber === 5) {
              await writeFile(
                preferences,
                "version = 1\n[features]\nmemory = true\n",
                { mode: 0o600 },
              );
              ask("reload-on", "/harmony preferences reload");
            } else if (promptNumber === 6)
              ask("disable", "/harmony memory disable");
            else if (promptNumber === 7)
              ask("decline", "Remember: coding-explanation=step-by-step");
            else {
              done = true;
              break;
            }
          }
        }
        if (failure) throw failure;
        assert.ok(done);
        assert.equal(phase, 13);
        assert.ok(
          sawDisabled,
          "local commands respect the disabled preference",
        );
        assert.equal(reviewed, 2);
        assert.ok(
          sawTopic && sawSearch && sawCompaction,
          "Pi displayed the local topic and completed index compaction",
        );
        assert.deepEqual(
          notices,
          ["en", "es"],
          "one local notice per draft or request, even for two sensitive lines",
        );
        assert.equal((await memory.inspect("detail"))?.value, "brief");
        assert.equal(
          (await memory.inspect("detail"))?.source,
          "pi-conversation",
        );
        assert.equal(
          (await memory.inspect("writing-format"))?.value,
          "bullets",
        );
        assert.equal(
          await memory.inspect("coding-explanation"),
          null,
          "model output and a declined request never become Memory",
        );
        assert.equal(
          (await memory.inspect("language"))?.value,
          "es",
          "tool output never becomes a user statement",
        );
        const workflow = await memory.topic("workflow");
        assert.equal(workflow.document?.name, "Workflow");
        assert.deepEqual(
          workflow.entries.map((row) => [row.slot, row.value]),
          [
            ["test-scope", "targeted-tests"],
            ["review-order", "blocking-first"],
            ["reference-order", "official-first"],
          ],
        );
        assert.ok(
          workflow.entries
            .slice(0, 2)
            .every((row) => row.source === "pi-conversation"),
        );
        assert.deepEqual(workflow.document?.sources, [
          "pi-conversation",
          "pi-draft",
        ]);
        const indexed = (await memory.snapshot()).index.find(
          (row) => row.topic === "workflow",
        );
        assert.equal(
          indexed?.description,
          "Testing, review, and reference preferences",
        );
        assert.doesNotMatch(
          JSON.stringify(indexed),
          /targeted-tests|blocking-first/,
        );
        const writing = await memory.topic("writing");
        assert.equal(writing.document?.name, "Writing");
        assert.deepEqual(writing.document?.sources, [
          "pi-operator",
          "pi-conversation",
        ]);
        assert.equal(writing.entries.length, 2);
        assert.equal(await memory.compact(), 0);
        assert.deepEqual(
          await memory.topic("writing"),
          writing,
          "repeated compact preserves revisions",
        );
        assert.doesNotMatch(
          (
            await readFile(join(home, ".pi/harmony/storage/state.sqlite3"))
          ).toString(),
          /SYNTHETIC-PRIVATE|DRAFT-PROJECT-DOCUMENT-FIXTURE/,
        );
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
        try {
          await closed;
        } finally {
          clearTimeout(kill);
        }
      }
      const journal = await Promise.all(
        (await readdir(sessions))
          .filter((name) => name.endsWith(".jsonl"))
          .map((name) => readFile(join(sessions, name), "utf8")),
      );
      assert.ok(journal.length > 0);
      assert.doesNotMatch(
        journal.join("\n"),
        /\[stated\] language = es|\[stated\] writing-examples = several|writing-examples=several|writing-examples several|DRAFT-SYNTHETIC-PRIVATE|DRAFT-PROJECT-DOCUMENT-FIXTURE|I prefer official documentation first/,
      );
      assert.match(journal.join("\n"), /Memory topic content was not retained/);
      // Ordinary user chat is not a Memory draft or the Memory database.
      const messages = journal.flatMap((file) =>
        file
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      );
      assert.ok(
        messages.some(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message.content).includes(
              "salud=SYNTHETIC-PRIVATE",
            ),
        ),
      );
    } finally {
      provider.closeAllConnections();
      provider.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);
