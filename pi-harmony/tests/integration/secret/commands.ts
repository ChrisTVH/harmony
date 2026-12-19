import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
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
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

for (const mode of [
  "ordinary",
  "initial",
  "managed",
  "review preferences",
  "permissive",
] as const) {
  const initialTask = mode === "initial";
  const managed = mode === "managed";
  const preferences = mode === "review preferences";
  const permissive = mode === "permissive";
  test.skipIf(!piCli || process.platform !== "linux")(
    "SSH retains authentication across turns (" + mode + ")",
    async () => {
      assert.ok(piCli);
      const home = await mkdtemp(join(tmpdir(), "harmony-ssh-commands-"));
      // Managed policy also covers the fail-closed path with preferences unloaded.
      if (!managed) {
        const settings = join(home, ".pi", "harmony");
        await mkdir(settings, { recursive: true });
        await writeFile(
          join(settings, "preferences.toml"),
          permissive
            ? 'version = 1\n[approvals]\nmode = "permissive"\n'
            : [
                "version = 1",
                "[approvals]",
                'mode = "strict"',
                "[approvals.moderate_risk]",
                "confirm_ssh_listings = " + preferences,
                "[approvals.high_risk]",
                "confirm_ssh_commands = " + preferences,
                ...(!preferences ? ["remember_ssh_approvals = true"] : []),
              ].join("\n"),
        );
      }
      const helper = join(home, "backend");
      const engine = join(home, "engine.mjs");
      const audit = join(home, "audit");
      const pin = "ab".repeat(32);
      const password = "harmony-test-" + randomBytes(18).toString("hex");
      const canary = Buffer.from(password);
      const digest = createHash("sha256").update(canary).digest("hex");
      const sessions = join(home, "sessions");
      const sensitive = [
        canary,
        Buffer.from(canary.toString("base64")),
        Buffer.from(canary.toString("hex")),
      ];
      const hasCanary = (bytes: Buffer): boolean =>
        sensitive.some((value) => bytes.includes(value));
      await writeFile(
        engine,
        [
          'import fs from "node:fs";',
          'import { createHash } from "node:crypto";',
          `const audit = ${JSON.stringify(audit)};`,
          "const commands = process.argv.slice(2);",
          'process.stdout.write("ready\\n");',
          'let pending = Buffer.alloc(0); let mode = "password";',
          "for await (const chunk of process.stdin) {",
          "  pending = Buffer.concat([pending, chunk]);",
          '  if (mode === "password") {',
          "    if (pending.length < 2) continue;",
          "    const len = pending.readUInt16BE();",
          "    if (pending.length < 2 + len) continue;",
          `    if (createHash("sha256").update(pending.subarray(2, 2 + len)).digest("hex") !== ${JSON.stringify(digest)}) process.exit(3);`,
          '    pending.fill(0, 2, 2 + len); pending = pending.subarray(2 + len); mode = "commands";',
          '    fs.appendFileSync(audit, "auth\\n"); process.stdout.write("session-ready\\n");',
          "  }",
          "  if (pending[0] === 255 || pending[0] === 254) {",
          "    if (pending.length < 3) continue;",
          "    const length = pending.readUInt16BE(1);",
          "    if (pending.length < length + 3) continue;",
          "    const listing = pending[0] === 255;",
          '    const path = pending.subarray(3, length + 3).toString("utf8");',
          '    fs.appendFileSync(audit, (listing ? "list:" : "exec:") + path + "\\n");',
          '    process.stdout.write(JSON.stringify({status:"exited",code:0,output:listing ? "project-folders" : "result: " + path}) + "\\n");',
          "    pending = pending.subarray(length + 3);",
          "  }",
          "  for (const index of pending) {",
          "    const cmd=commands[index]; if (!cmd) process.exit(4);",
          '    fs.appendFileSync(audit, cmd + "\\n");',
          '    process.stdout.write(JSON.stringify({status:"exited",code:0,output:"remote: " + cmd}) + "\\n");',
          "  }",
          "  pending = Buffer.alloc(0);",
          "}",
        ].join("\n"),
      );
      const quote = (value: string): string =>
        "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(
        helper,
        [
          "#!/bin/sh",
          `[ "$1" = --operator-secret-ssh-scoped-session ] || exec ${quote(harmonyBin)} "$@"`,
          '[ "$5" = list-exec ] || exit 8',
          "shift 5",
          `exec ${quote(process.execPath)} ${quote(engine)} "$@"`,
        ].join("\n") + "\n",
        { mode: 0o700 },
      );

      const steps = [
        {
          params: initialTask
            ? { consumer: "ssh-auth", commands: ["pwd"] }
            : { consumer: "ssh-auth" },
        },
        ...(initialTask
          ? [
              {
                expected: "SSH command session opened.",
                params: { consumer: "ssh-exec", command: "pwd" },
              },
            ]
          : []),
        {
          expected: initialTask ? "remote: pwd" : "SSH command session opened.",
          answer: "CONNECTED_AND_IDLE",
        },
        {
          expected: "List folders now.",
          params: {
            consumer: "ssh-exec",
            commands: ["not-allowed", "not-allowed-either"],
          },
        },
        {
          expected: "Invalid SSH action arguments.",
          params: { consumer: "ssh-list-directories", path: "../outside" },
        },
        {
          expected: "relative directory path",
          params: { consumer: "ssh-list-directories", path: "projects" },
        },
        {
          expected: "project-folders",
          params: { consumer: "ssh-exec", commands: ["whoami"] },
        },
        {
          expected: "result: whoami",
          params: { consumer: "ssh-exec", command: "uname -a" },
        },
        {
          expected: "The new SSH command was not authorized.",
          params: { consumer: "ssh-exec", command: "hostname" },
        },
        { expected: "result: hostname", params: { consumer: "ssh-close" } },
        {
          expected: "SSH session closed.",
          params: { consumer: "ssh-exec", command: "whoami" },
        },
        { expected: "No SSH command session is open." },
        { expected: "Reconnect by SSH.", params: { consumer: "ssh-auth" } },
        {
          expected: "No password was sent.",
          answer: "CANCELLED_WITHOUT_PASSWORD",
        },
      ];
      let index = 0;
      let fault: unknown;
      const server = createServer(async (req, res) => {
        try {
          const body = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          assert.ok(
            !hasCanary(Buffer.from(body)),
            "Credential appeared in a provider request.",
          );
          const turn = index++;
          const step = steps[turn];
          assert.ok(step);
          if (step.expected)
            assert.ok(body.includes(step.expected), step.expected);
          const event = (delta: object, finish_reason: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "cmd",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            (step.params
              ? event(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: `ssh_${turn}`,
                        type: "function",
                        function: {
                          name: "harmony_secret",
                          arguments: JSON.stringify(step.params),
                        },
                      },
                    ],
                  },
                  null,
                ) + event({}, "tool_calls")
              : event(
                  {
                    role: "assistant",
                    content: "answer" in step ? step.answer : "COMMANDS_DONE",
                  },
                  null,
                ) + event({}, "stop")) + "data: [DONE]\n\n",
          );
        } catch (error) {
          fault = error;
          res.writeHead(500).end();
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      let screen = "";
      await using terminal = new Bun.Terminal({
        cols: 100,
        rows: 27,
        data(_, bytes) {
          screen += Buffer.from(bytes).toString("utf8");
        },
      });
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
            HARMONY_BIN: helper,
            HARMONY_SECRET_BROKER_SHA256: createHash("sha256")
              .update(await readFile(helper))
              .digest("hex"),
            HARMONY_SECRET_SSH: "1",
            HARMONY_SECRET_SSH_ENDPOINT: "127.0.0.1:2201",
            HARMONY_SECRET_SSH_USER: "fixture",
            HARMONY_SECRET_SSH_SHA256: pin,
            HARMONY_FIXTURE_PREFERENCES: managed ? undefined : "1",
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${addr.port}/v1`,
            HARMONY_PERMISSION_RULES: JSON.stringify({
              rules: [
                {
                  action: "secret.ssh",
                  resource: "fixture@127.0.0.1:2201#*",
                  effect: "ask",
                },
                {
                  action: "secret.ssh.command",
                  resource: "fixture@127.0.0.1:2201#*::whoami",
                  effect: "allow",
                },
                {
                  action: "secret.ssh.command",
                  resource: "fixture@127.0.0.1:2201#*::uname -a",
                  effect: "deny",
                },
              ],
              ...(managed
                ? {
                    force_ask: [
                      {
                        action: "secret.ssh.command",
                        resource:
                          "fixture@127.0.0.1:2201#*::operation:list-directories:projects",
                        effect: "ask",
                      },
                      {
                        action: "secret.ssh.command",
                        resource:
                          "fixture@127.0.0.1:2201#*::operation:session-commands",
                        effect: "ask",
                      },
                    ],
                  }
                : {}),
            }),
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
        assert.ok(screen.includes(marker, from), marker);
      }
      try {
        await until("HARMONY_SECRET_TEST_READY", 25_000);
        await Bun.sleep(250);
        terminal.write(
          initialTask ? "Connect by SSH and run pwd.\r" : "Connect by SSH.\r",
        );
        if (!permissive) {
          await until("Authorize this SSH command session?");
          assert.ok(
            screen.includes("Keep this connection open for later tasks"),
          );
          if (!initialTask && !managed) await until("This session");
          terminal.write(initialTask || managed ? "a" : "s");
        }
        await until("Type or paste password");
        if (permissive)
          assert.ok(!screen.includes("Authorize this SSH command session?"));
        terminal.write("\x1b[200~" + password + "\x1b[201~");
        await until("•".repeat(password.length));
        terminal.write("\r");
        await until("CONNECTED_AND_IDLE");
        await Bun.sleep(200);
        const initialAudit = initialTask ? "auth\npwd\n" : "auth\n";
        assert.equal(await readFile(audit, "utf8"), initialAudit);
        let approvalStart = screen.length;
        terminal.write("List folders now.\r");
        if (managed || preferences) {
          await until(
            "List this directory on the open SSH session?",
            8000,
            approvalStart,
          );
          assert.equal(await readFile(audit, "utf8"), initialAudit);
          approvalStart = screen.length;
          terminal.write("a");
          await until(
            "Run this command on the open SSH session?",
            8000,
            approvalStart,
          );
          assert.equal(
            await readFile(audit, "utf8"),
            initialAudit + "list:projects\n",
          );
          approvalStart = screen.length;
          terminal.write("a");
        }
        await until(
          "Run this command on the open SSH session?",
          8000,
          approvalStart,
        );
        assert.equal(
          await readFile(audit, "utf8"),
          initialAudit + "list:projects\nexec:whoami\n",
        );
        terminal.write("a");
        await until("COMMANDS_DONE");
        assert.equal(
          await readFile(audit, "utf8"),
          initialAudit + "list:projects\nexec:whoami\nexec:hostname\n",
        );
        await Bun.sleep(200);
        const again = screen.length;
        terminal.write("Reconnect by SSH.\r");
        if (initialTask || managed) {
          await until("Authorize this SSH command session?", 8000, again);
          terminal.write("a");
        }
        await until("Type or paste password", 8000, again);
        if (!initialTask && !managed)
          assert.ok(
            !screen.includes("Authorize this SSH command session?", again),
          );
        terminal.write("\x1b");
        await until("CANCELLED_WITHOUT_PASSWORD");
        assert.equal(index, steps.length);
        assert.equal(
          await readFile(audit, "utf8"),
          initialAudit + "list:projects\nexec:whoami\nexec:hostname\n",
        );
        assert.ok(
          !hasCanary(Buffer.from(screen)),
          "Credential appeared in terminal output.",
        );
        const history = (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        );
        assert.equal(history.length, 1);
        assert.ok(
          (await readFile(join(sessions, history[0] ?? ""), "utf8")).includes(
            "CANCELLED_WITHOUT_PASSWORD",
          ),
        );
        for await (const file of new Bun.Glob("**/*").scan({
          cwd: home,
          dot: true,
          onlyFiles: true,
        })) {
          assert.ok(
            !hasCanary(await readFile(join(home, file))),
            "Credential persisted in a sandbox file: " + file,
          );
        }
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
        await rm(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
}
