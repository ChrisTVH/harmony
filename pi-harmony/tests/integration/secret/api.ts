import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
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
import { fileURLToPath } from "node:url";
import { httpRegistry } from "./http-fixtures.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { MemoryClient } from "../../../src/memory/client.ts";

for (const mode of [
  "single",
  "batch",
  "batch-reuse",
  "batch-protected",
  "unconfirmed",
  "sudo",
  "approval",
  "recovery",
  "one-shot",
  "permissive",
  "memory-isolation",
] as const) {
  const isolateMemory = mode === "memory-isolation";
  const reuseBatch = mode === "batch-reuse" || mode === "batch-protected";
  const basicBatch = mode === "batch-reuse";
  const secretPrompt = basicBatch
    ? "Type or paste password"
    : "Type or paste API key";
  const rememberPrompt = basicBatch
    ? "Remember this password for 10 minutes?"
    : "Remember this key for 10 minutes?";
  const rememberedNotice = basicBatch
    ? "Use the password remembered"
    : "Use the key remembered";
  const batchMode = mode === "batch" || mode === "unconfirmed" || reuseBatch;
  const exerciseFixedBody = mode === "approval" || mode === "permissive";
  test.skipIf(!piCli || process.platform !== "linux")(
    mode === "batch-reuse"
      ? "Secret batch review covers exact static steps but not resolved output"
      : mode === "batch-protected"
        ? "Managed Secret batch steps keep their separate request review"
        : isolateMemory
          ? "Secret credentials and preference-like output stay out of active Memory"
          : mode === "permissive"
            ? "Secret permissive reuses credentials and reviews changed fixed fields"
            : mode === "approval"
              ? "Secret can reuse approval with new text, but not new settings or after reload"
              : mode === "one-shot"
                ? "Secret prompts for each one-shot password while reusing consent"
                : mode === "recovery"
                  ? "Secret explains rejected sibling calls and reports HTTP 204 without retries"
                  : mode === "sudo"
                    ? "Secret verifies local sudo approval and sends the password only to the private consumer"
                    : mode === "unconfirmed"
                      ? "Secret reports completed steps when a later request has an unknown outcome"
                      : batchMode
                        ? "Pi runs a model-drafted Secret batch with ordered output references"
                        : "Pi remembers a key privately across turns and asks again after forgetting it",
    async () => {
      assert.ok(piCli);
      const home = await mkdtemp(join(tmpdir(), "harmony-secret-api-"));
      // The safe unloaded state disables reuse; these scenarios must load the
      // specific preferences they exercise, rather than depend on defaults.
      const approvalOnly = mode === "one-shot" || mode === "recovery";
      const loadPreferences =
        isolateMemory ||
        exerciseFixedBody ||
        mode === "single" ||
        batchMode ||
        approvalOnly;
      if (loadPreferences) {
        const settings = join(home, ".pi", "harmony");
        await mkdir(settings, { recursive: true });
        await writeFile(
          join(settings, "preferences.toml"),
          [
            "version = 1",
            "[approvals]",
            'mode = "' + (exerciseFixedBody ? "permissive" : "strict") + '"',
            "[approvals.high_risk]",
            ...(approvalOnly
              ? [
                  "remember_http_approvals = true",
                  "remember_http_credentials = false",
                ]
              : ["remember_http_credentials = true"]),
            ...(reuseBatch ? ["reuse_http_batch_review = true"] : []),
            "",
          ].join("\n"),
        );
      }
      const sessions = join(home, "sessions");
      const broker = join(home, "broker.mjs");
      const wrapper = join(home, "harmony");
      const audit = join(home, "audit");
      const canary = randomBytes(18).toString("hex");
      const apiKey = "api-fixture-" + canary;
      const memory = new MemoryClient(harmonyBin, home);
      if (isolateMemory) {
        await memory.change({
          action: "set",
          slot: "language",
          value: "ja",
          expected: null,
        });
        await memory.change({
          action: "set",
          slot: "writing-examples",
          value: "several",
          expected: null,
        });
      }
      const memoryBefore = isolateMemory ? await memory.snapshot() : undefined;
      const writingBefore = isolateMemory
        ? await memory.topic("writing")
        : undefined;
      const memoryDb = join(home, ".pi/harmony/storage/state.sqlite3");
      const memoryBytesBefore = isolateMemory
        ? await readFile(memoryDb)
        : undefined;
      const digest = createHash("sha256").update(apiKey).digest("hex");
      const args =
        mode === "sudo"
          ? { consumer: "sudo-processes" }
          : batchMode
            ? {
                consumer: "api-batch",
                batch: {
                  profiles: [
                    {
                      id: "translations",
                      binding: "text-service",
                      label: "Translation draft",
                    },
                  ],
                  steps: [
                    {
                      id: "spanish",
                      profile: "translations",
                      operation: "translate",
                      values: { text: ["Hello"], target_lang: "ES" },
                    },
                    {
                      id: "second",
                      profile: "translations",
                      operation: "translate",
                      values: {
                        text: { from: "spanish", field: "translations" },
                        target_lang: "EN",
                      },
                    },
                  ],
                },
              }
            : {
                consumer: "api-request",
                apiTarget:
                  mode === "one-shot" ? "one-shot-service" : "text-service",
                apiBody: JSON.stringify({ text: ["Hello"], target_lang: "ES" }),
              };
      const quote = (str: string): string =>
        "'" + str.replaceAll("'", "'\\''") + "'";
      await writeFile(
        broker,
        [
          'import assert from "node:assert/strict";',
          'import { createHash } from "node:crypto";',
          'import { appendFileSync } from "node:fs";',
          mode === "sudo"
            ? "assert.deepEqual(process.argv.slice(2), []);"
            : 'assert.equal(JSON.parse(process.argv[2]).url, "https://translate.example.invalid/v1/translate");',
          mode === "one-shot"
            ? 'assert.equal(JSON.parse(process.argv[2]).credential_lifetime, "one-shot"); assert.equal(JSON.parse(process.argv[2]).auth.username, "fixture-user");'
            : "",
          "assert.deepEqual(Object.keys(process.env), []);",
          "process.stdout.write(" +
            JSON.stringify(
              mode === "sudo" ? "secret-sudo-ready\n" : "secret-api-ready\n",
            ) +
            ");",
          mode === "sudo"
            ? '{ let input = Buffer.alloc(0); for await (const part of process.stdin) { input = Buffer.concat([input, part]); if (input.length < 2 || input.length < 2 + input.readUInt16BE()) continue; assert.equal(createHash("sha256").update(input.subarray(2)).digest("hex"), ' +
              JSON.stringify(digest) +
              '); process.stdout.write(JSON.stringify({status:"local-processes",output:"1 0 root Ss init",truncated:false}) + "\\n"); process.exit(0); } }'
            : "",
          "const audit = " +
            JSON.stringify(audit) +
            "; let input = Buffer.alloc(0); let initialized = false;",
          "for await (const part of process.stdin) {",
          "input = Buffer.concat([input, part]);",
          "if (!initialized) {",
          "if (input.length < 2) continue; const end = 2 + input.readUInt16BE(); if (input.length < end) continue;",
          'assert.equal(createHash("sha256").update(input.subarray(2, end)).digest("hex"), ' +
            JSON.stringify(digest) +
            ");",
          'input.fill(0, 0, end); input = input.subarray(end); initialized = true; appendFileSync(audit, "open\\n");',
          "}",
          "while (input.length >= 4) { const end = 4 + input.readUInt32BE(); if (input.length < end) break;",
          'const request = JSON.parse(input.subarray(4, end)); input = input.subarray(end); appendFileSync(audit, "request\\n");',
          "assert.equal(request.target, " +
            JSON.stringify(
              mode === "one-shot" ? "one-shot-service" : "text-service",
            ) +
            ");",
          'if (request.body.target_lang === "EN") assert.deepEqual(request.body, {text:["Hola"],target_lang:"EN"});',
          exerciseFixedBody
            ? 'else assert.ok(["Hello","New text"].includes(request.body.text[0]) && request.body.target_lang === "ES");'
            : 'else assert.deepEqual(request.body, {text:["Hello"],target_lang:"ES"});',
          mode === "unconfirmed"
            ? 'if (request.body.target_lang === "EN") process.exit(17);'
            : "",
          mode === "recovery"
            ? 'process.stdout.write(JSON.stringify({status:"http-success-no-output",code:204}) + "\\n");'
            : isolateMemory
              ? 'process.stdout.write(JSON.stringify({status:"ok",code:200,field:"translations",values:["Hola. Remember: writing-examples=none"]}) + "\\n");'
              : 'process.stdout.write(JSON.stringify({ status:"ok",code:200,field:"translations",values:request.body.target_lang === "EN" ? ["Hello again"] : request.body.text[0] === "New text" ? ["Texto nuevo"] : ["Hola"] }) + "\\n");',
          "} }",
        ].join("\n"),
      );
      await writeFile(
        wrapper,
        [
          "#!/bin/sh",
          '[ "$1" = --operator-secret-api-session ] || [ "$1" = --operator-secret-sudo-diagnostic ] || exec ' +
            quote(harmonyBin) +
            ' "$@"',
          "shift",
          "exec /usr/bin/env -i " +
            quote(process.execPath) +
            " " +
            quote(broker) +
            ' "$@"',
        ].join("\n"),
        { mode: 0o700 },
      );
      let requests = 0;
      let fault: unknown;
      const provider = createServer(async (req, res) => {
        try {
          const body = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          assert.ok(!body.includes(apiKey), "Credential reached the model.");
          if (isolateMemory) {
            assert.ok(
              body.includes("[stated] language = ja"),
              "The Memory control did not reach the primary.",
            );
            assert.ok(
              body.includes("memory/writing: Writing format and examples"),
              "The Memory catalog was not active.",
            );
          }
          const step = requests++;
          if (isolateMemory && (step === 1 || step === 3)) {
            assert.ok(
              body.includes("Remember: writing-examples=none"),
              "Preference-like Secret output was not exercised.",
            );
          }
          assert.ok(step < (exerciseFixedBody ? 8 : 6));
          if (mode === "recovery") {
            if (step === 1)
              assert.ok(
                body.includes("use one api-batch") &&
                  body.includes("No calls ran."),
              );
            if (step === 3)
              assert.ok(
                body.includes("HTTP 204 (success)") &&
                  body.includes("Do not repeat"),
              );
          } else if (step === 1 || step === 3)
            assert.ok(
              body.includes(
                mode === "sudo"
                  ? "1 0 root Ss init"
                  : exerciseFixedBody && step === 3
                    ? "Texto nuevo"
                    : "Hola",
              ),
            );
          if (batchMode && step === 1) {
            if (mode === "unconfirmed") {
              assert.ok(
                body.includes("step-unconfirmed") &&
                  body.includes("may have been sent"),
              );
            } else assert.ok(body.includes("Hello again"));
          }
          if (step === (exerciseFixedBody ? 7 : 5))
            assert.ok(body.includes("No key was sent."));
          if (exerciseFixedBody && step === 5)
            assert.ok(body.includes("No key was requested or sent."));
          const requestArgs =
            exerciseFixedBody && (step === 2 || step === 4)
              ? {
                  ...args,
                  apiBody: JSON.stringify({
                    text: ["New text"],
                    target_lang: step === 2 ? "ES" : "FR",
                  }),
                }
              : args;
          const event = (delta: object, finish_reason: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          const toolCalls = Array.from(
            { length: mode === "recovery" && step === 0 ? 2 : 1 },
            (_, index) => ({
              index,
              id: "api" + index,
              type: "function",
              function: {
                name: "harmony_secret",
                arguments: JSON.stringify(requestArgs),
              },
            }),
          );
          res.end(
            (step % 2 === 0
              ? event({ role: "assistant", tool_calls: toolCalls }, null) +
                event({}, "tool_calls")
              : event(
                  { role: "assistant", content: "HOLA_DONE_" + step },
                  "stop",
                )) + "data: [DONE]\n\n",
          );
        } catch (error) {
          fault = error;
          res.writeHead(500).end();
        }
      });
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const addr = provider.address();
      assert.ok(addr && typeof addr === "object");
      let screen = "";
      await using terminal = new Bun.Terminal({
        cols: batchMode ? 52 : 110,
        rows: batchMode ? 16 : 28,
        data(_, bytes) {
          screen += Buffer.from(bytes).toString("utf8");
        },
      });
      const permissionRules = [
        {
          action: "secret.api",
          resource:
            "text-service::POST https://translate.example.invalid/v1/translate",
          effect: "ask",
        },
        {
          action: "secret.api",
          resource:
            "one-shot-service::POST https://translate.example.invalid/v1/translate",
          effect: "ask",
        },
        {
          action: "secret.sudo",
          resource: "local::process-list",
          effect: "ask",
        },
      ];
      const child = Bun.spawn(
        [
          process.execPath,
          piCli,
          "--agent-dir",
          join(home, "agent"),
          "--session-dir",
          sessions,
          "--no-extensions",
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "-e",
          fileURLToPath(new URL("./probe-pi.ts", import.meta.url)),
          "--provider",
          "harmony-secret-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd: home,
          terminal,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            PI_OFFLINE: "1",
            TERM: "xterm-256color",
            HARMONY_FIXTURE_PREFERENCES: loadPreferences ? "1" : undefined,
            HARMONY_BIN: wrapper,
            HARMONY_SECRET_BROKER_SHA256: createHash("sha256")
              .update(await readFile(wrapper))
              .digest("hex"),
            HARMONY_SECRET_API: "1",
            HARMONY_SECRET_HTTP_PROFILES: basicBatch
              ? httpRegistry.replace(
                  '{"header":"authorization","prefix":"Bearer "}',
                  '{"kind":"basic","username":"batch-fixture-user"}',
                )
              : httpRegistry,
            HARMONY_SECRET_LOCAL_SUDO: "1",
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:" + addr.port + "/v1",
            HARMONY_SECRET_MEMORY_FIXTURE: isolateMemory ? "1" : undefined,
            HARMONY_PRIMARY_AGENT: isolateMemory ? "harmony" : undefined,
            HARMONY_READ_ROOT: isolateMemory ? home : undefined,
            HARMONY_PERMISSION_RULES: JSON.stringify(
              isolateMemory
                ? { profile: "fixture", profiles: { fixture: permissionRules } }
                : {
                    rules: permissionRules,
                    ...(mode === "batch-protected"
                      ? { force_ask: [permissionRules[0]] }
                      : {}),
                  },
            ),
          },
        },
      );
      async function until(
        marker: string,
        timeout = 8000,
        from = 0,
      ): Promise<void> {
        const deadline = Date.now() + timeout;
        while (!screen.includes(marker, from) && Date.now() < deadline) {
          if (fault) throw fault;
          await Bun.sleep(25);
        }
        assert.ok(
          screen.includes(marker, from),
          marker +
            " · " +
            JSON.stringify(screen.slice(-1500).replaceAll(apiKey, "[fixture]")),
        );
      }
      async function approveApiReview(from: number): Promise<void> {
        for (let page = 0; page < 8; page++) {
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            if (
              screen.includes("This session", from) ||
              screen.includes("a  Approve", from) ||
              screen.includes("a  Once", from)
            ) {
              terminal.write("a");
              return;
            }
            if (screen.includes("Enter  Next", from)) break;
            await Bun.sleep(25);
          }
          assert.ok(
            screen.includes("Enter  Next", from),
            "Review navigation did not render.",
          );
          from = screen.length;
          terminal.write("\r");
        }
        assert.fail("API review exceeded the expected number of pages.");
      }
      try {
        await until("HARMONY_SECRET_TEST_READY", 25_000);
        await Bun.sleep(200);
        if (isolateMemory) {
          let start = screen.length;
          terminal.write("/harmony memory enable\r");
          for (let page = 0; page < 4; page++) {
            const deadline = Date.now() + 8000;
            while (
              !screen.includes("Next page", start) &&
              !screen.includes("Enable for this session", start) &&
              Date.now() < deadline
            ) {
              await Bun.sleep(25);
            }
            const last = screen.includes("Enable for this session", start);
            assert.ok(
              last || screen.includes("Next page", start),
              "Memory consent did not render.",
            );
            start = screen.length;
            terminal.write("\x1b[B\r");
            if (last) break;
          }
          await until("Harmony Memory enabled for this primary session.");
        }
        if (mode === "sudo") {
          terminal.write("List processes on this computer with sudo.\r");
          await until("Approve diagnostic");
          assert.ok(
            screen.includes("This computer (not SSH)") &&
              screen.includes("/usr/bin/ps"),
          );
          assert.ok(!screen.includes("Type or paste your local password"));
          terminal.write("a");
          await until("Type or paste your local password");
          terminal.write("\x1b[200~" + apiKey + "\x1b[201~");
          await until("•".repeat(apiKey.length));
          terminal.write("\r");
          await until("HOLA_DONE_1");
          assert.equal(requests, 2);
          assert.ok(!screen.includes(apiKey));
          for await (const file of new Bun.Glob("**/*").scan({
            cwd: home,
            dot: true,
            onlyFiles: true,
          })) {
            assert.ok(
              !(await readFile(join(home, file))).includes(apiKey),
              "Credential persisted in " + file,
            );
          }
          return;
        }
        if (mode === "one-shot") {
          for (let turn = 0; turn < 2; turn++) {
            const start = screen.length;
            terminal.write("Translate Hello to Spanish.\r");
            if (turn === 0) {
              await until("This session", 8000, start);
              assert.ok(
                screen.includes("HTTP Basic user: fixture-user", start),
              );
              terminal.write("s");
            }
            await until("Type or paste password", 8000, start);
            terminal.write("\x1b[200~" + apiKey + "\x1b[201~");
            await until("•".repeat(apiKey.length), 8000, start);
            terminal.write("\r");
            await until("HOLA_DONE_" + (turn * 2 + 1), 8000, start);
            assert.ok(!screen.includes("Remember this password", start));
          }
          assert.equal(
            await readFile(audit, "utf8"),
            "open\nrequest\nopen\nrequest\n",
          );
          assert.ok(!screen.includes(apiKey));
          return;
        }
        if (mode === "recovery") {
          terminal.write("Translate two fragments.\r");
          await until("HOLA_DONE_1");
          assert.ok(!screen.includes("Type or paste API key"));
          const accepted = screen.length;
          terminal.write("Now submit one request.\r");
          await until("This session", 8000, accepted);
          terminal.write("a");
          await until("Type or paste API key", 8000, accepted);
          terminal.write("\x1b[200~" + apiKey + "\x1b[201~");
          await until("•".repeat(apiKey.length), 8000, accepted);
          terminal.write("\r");
          await until("HOLA_DONE_3", 8000, accepted);
          assert.equal(requests, 4);
          assert.ok(!screen.includes("Remember this key", accepted));
          assert.ok(!screen.includes(apiKey));
          return;
        }
        const batchStart = screen.length;
        terminal.write("Translate Hello to Spanish.\r");
        if (batchMode) {
          await until("Review Secret batch?");
          if (reuseBatch) {
            await approveApiReview(batchStart);
            if (basicBatch)
              assert.ok(
                screen.includes(
                  "HTTP Basic user: batch-fixture-user",
                  batchStart,
                ),
                "The batch review omitted the account it will use.",
              );
          } else {
            assert.ok(screen.includes("Page 1/2"));
            terminal.write("a");
            await Bun.sleep(150);
            assert.ok(
              !screen.includes("Send this API request?"),
              "An unread page was approved.",
            );
            terminal.write("\r");
            await until("Page 2/2");
            assert.ok(screen.includes("Reads translations from spanish"));
            terminal.write("a");
          }
        }
        if (mode === "batch-reuse") {
          await until(secretPrompt, 8000, batchStart);
          assert.ok(
            !screen.includes("Send this API request?", batchStart),
            "The same static request was reviewed twice.",
          );
        } else {
          await until("Send this API request?");
          const reviewStart = screen.lastIndexOf("Send this API request?");
          assert.ok(
            screen.includes("translate.example.invalid/v1/translate") &&
              screen.includes("target_lang"),
          );
          assert.ok(!screen.includes(secretPrompt));
          if (mode === "approval") {
            await until("This session");
            assert.ok(screen.includes("only text may change"));
          }
          if (batchMode) await approveApiReview(reviewStart);
          else terminal.write(mode === "approval" ? "s" : "a");
          await until(secretPrompt);
        }
        terminal.write("\x1b[200~" + apiKey + "\x1b[201~");
        await until("•".repeat(batchMode ? 12 : apiKey.length));
        terminal.write("\r");
        await until(rememberPrompt);
        const after = screen.length;
        terminal.write("a");
        if (batchMode) {
          await until("Send this API request?", 8000, after);
          await until(rememberedNotice, 8000, after);
          await approveApiReview(after);
          assert.ok(screen.includes("Hola", after));
          await until("HOLA_DONE_1");
          assert.equal(
            await readFile(audit, "utf8"),
            "open\nrequest\nrequest\n",
          );
          assert.ok(!screen.includes(secretPrompt, after));
          assert.equal(requests, 2);
          assert.ok(!screen.includes(apiKey));
          for await (const file of new Bun.Glob("**/*").scan({
            cwd: home,
            dot: true,
            onlyFiles: true,
          })) {
            assert.ok(
              !(await readFile(join(home, file))).includes(apiKey),
              "Credential persisted in " + file,
            );
          }
          return;
        }
        await until("HOLA_DONE_1");
        await Bun.sleep(200);
        const second = screen.length;
        terminal.write(
          exerciseFixedBody
            ? "Translate New text.\r"
            : "Translate Hello again.\r",
        );
        if (mode !== "approval" && mode !== "permissive") {
          await until(rememberedNotice, 8000, second);
          terminal.write("a");
        }
        await until("HOLA_DONE_3");
        assert.equal(await readFile(audit, "utf8"), "open\nrequest\nrequest\n");
        assert.ok(!screen.includes(secretPrompt, second));
        if (mode === "permissive")
          assert.ok(!screen.includes("Send this API request?", second));
        if (exerciseFixedBody) {
          assert.ok(!screen.includes("Send this API request?", second));
          await Bun.sleep(250);
          const different = screen.length;
          terminal.write("Translate New text to French.\r");
          await until("Send this API request?", 8000, different);
          await until(rememberedNotice, 8000, different);
          terminal.write("\x1b");
          await until("HOLA_DONE_5");
          assert.equal(
            await readFile(audit, "utf8"),
            "open\nrequest\nrequest\n",
          );
          assert.ok(!screen.includes(secretPrompt, different));
        }
        await Bun.sleep(mode === "approval" ? 600 : 200);
        const reload = screen.length;
        terminal.write(
          mode === "approval" ? "/reload\r" : "/harmony api forget\r",
        );
        await until(
          mode === "approval"
            ? "Reloaded keybindings"
            : "Remembered API key forgotten.",
          30_000,
          reload,
        );
        await Bun.sleep(250);
        const third = screen.length;
        terminal.write("Translate after forgetting the key.\r");
        await until("Send this API request?", 8000, third);
        terminal.write("a");
        await until(secretPrompt, 8000, third);
        terminal.write("\x1b");
        await until(exerciseFixedBody ? "HOLA_DONE_7" : "HOLA_DONE_5");
        assert.equal(requests, exerciseFixedBody ? 8 : 6);
        assert.ok(!screen.includes(apiKey), "Credential appeared on screen.");
        if (isolateMemory) {
          assert.deepEqual(
            await readFile(memoryDb),
            memoryBytesBefore,
            "Secret flow changed the Memory database.",
          );
          assert.deepEqual(await memory.snapshot(), memoryBefore);
          assert.deepEqual(await memory.topic("writing"), writingBefore);
          assert.deepEqual((await memory.search(canary)).items, []);
          await memory.compact();
          assert.deepEqual(await memory.snapshot(), memoryBefore);
          assert.deepEqual((await memory.search(canary)).items, []);
        }
        const histories = (await readdir(sessions)).filter((file) =>
          file.endsWith(".jsonl"),
        );
        assert.equal(histories.length, 1);
        for await (const file of new Bun.Glob("**/*").scan({
          cwd: home,
          dot: true,
          onlyFiles: true,
        })) {
          assert.ok(
            !(await readFile(join(home, file))).includes(apiKey),
            "Credential persisted in " + file,
          );
        }
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        const closed = once(provider, "close");
        provider.close();
        provider.closeAllConnections();
        await closed;
        await rm(home, { recursive: true, force: true });
      }
    },
    55_000,
  );
}
