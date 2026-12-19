import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SECRET_TOOL, SAMPLE } from "../../../src/secret/contract.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Secret PTY sends only a receipt to the model and persists no input",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-secret-pty-"));
    const sessions = join(home, "history");
    const extension = fileURLToPath(new URL("./probe-pi.ts", import.meta.url));
    const password = "fixture-pass-é文";
    const hasInput = (text: string): boolean =>
      [SAMPLE, password].some((value) => text.includes(value));
    const binary = join(home, "fixture-harmony");
    const changed = join(home, "different-host-key");
    const pin = "ab".repeat(32);
    const quote = (text: string): string =>
      "'" + text.replaceAll("'", "'\\''") + "'";
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `[ "$1" = --operator-secret-ssh ] || exec ${quote(harmonyBin)} "$@"`,
        `if test -f ${quote(changed)} && [ "$2" = 127.0.0.1:2201 ]; then printf 'host-mismatch\\n'; exit; fi`,
        `if [ "$4" = discover ]; then printf 'host-key:%s\\n' '${pin}'; IFS= read -r approved || exit; [ "$approved" = '${pin}' ] || exit 2; else [ "$4" = '${pin}' ] || exit 3; fi`,
        "printf 'ready\\n'",
        "IFS= read -r supplied || :",
        `if [ "$supplied" = ${quote(password)} ]; then printf 'verified\\n'; else printf 'rejected\\n'; fi`,
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    let requests = 0;
    let localError: unknown;
    const provider = createServer(async (req, res) => {
      try {
        const wire = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        assert.ok(wire.includes(SECRET_TOOL));
        assert.ok(!hasInput(wire));
        const turn = requests++;
        assert.ok(requests <= 11);
        const expectations = new Map([
          [1, "Local public Secret probe verified"],
          [3, "SSH password authentication succeeded"],
          [5, "SSH password authentication succeeded"],
          [7, "SSH host key did not match"],
          [
            9,
            "The operator cancelled SSH authentication before submitting a password.",
          ],
          [10, "No prompt was opened. Wait for a new user request."],
        ]);
        const expected = expectations.get(turn);
        if (expected) assert.ok(wire.includes(expected), expected);
        const call = (turn % 2 === 0 && turn < 10) || turn === 9;
        const params =
          turn === 0
            ? { consumer: "local-probe" }
            : {
                consumer: "ssh-auth",
                destination: {
                  user: "fixture",
                  endpoint: turn >= 8 ? "127.0.0.1:2202" : "127.0.0.1:2201",
                },
              };
        const chunk = (delta: object, finish_reason: string | null): string =>
          "data: " +
          JSON.stringify({
            id: "probe",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n";
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          (call
            ? chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `fixture_${turn}`,
                      type: "function",
                      function: {
                        name: SECRET_TOOL,
                        arguments: JSON.stringify(params),
                      },
                    },
                  ],
                },
                null,
              ) + chunk({}, "tool_calls")
            : chunk(
                { role: "assistant", content: `FIXTURE_DONE_${turn}` },
                null,
              ) + chunk({}, "stop")) + "data: [DONE]\n\n",
        );
      } catch (error) {
        localError = error;
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    const addr = provider.address();
    assert.ok(addr && typeof addr === "object");
    let output = "";
    await using terminal = new Bun.Terminal({
      cols: 100,
      rows: 27,
      data(_terminal, bytes) {
        output += Buffer.from(bytes).toString("utf8");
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
        extension,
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
          TERM: "xterm-256color",
          PI_OFFLINE: "1",
          HARMONY_BIN: binary,
          HARMONY_SECRET_BROKER_SHA256: createHash("sha256")
            .update(await readFile(binary))
            .digest("hex"),
          HARMONY_SECRET_PROBE: "1",
          HARMONY_SECRET_SSH: "1",
          HARMONY_SECRET_SSH_PROPOSED: "1",
          HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${addr.port}/v1`,
          HARMONY_PERMISSION_RULES: JSON.stringify({
            rules: [
              {
                action: "secret.probe",
                resource: "local-probe",
                effect: "ask",
              },
              {
                action: "secret.ssh",
                resource: "fixture@127.0.0.1:*",
                effect: "ask",
              },
              { action: "secret.ssh.command", resource: "*", effect: "deny" },
            ],
          }),
        },
      },
    );
    async function waitFor(
      text: string,
      offset = 0,
      timeout = 9000,
    ): Promise<void> {
      const deadline = Date.now() + timeout;
      while (!output.includes(text, offset) && Date.now() < deadline) {
        if (localError) throw localError;
        await Bun.sleep(20);
      }
      assert.ok(
        output.includes(text, offset),
        `Missing terminal marker: ${text}; requests: ${requests}; tail: ${JSON.stringify(output.slice(-900).replaceAll(SAMPLE, "[fixture]").replaceAll(password, "[fixture]"))}`,
      );
    }
    try {
      await waitFor("HARMONY_SECRET_TEST_READY", 0, 30000);
      await Bun.sleep(250);
      terminal.write("Run the offline local fixture.\r");
      await waitFor("Harmony Secret: local probe");
      assert.equal(requests, 1);
      await waitFor("________________");
      const typedOffset = output.length;
      terminal.write("har");
      await waitFor("•••", typedOffset);
      terminal.write("\x7f\x7f\x7f");
      await waitFor("________________", typedOffset);
      const pastedOffset = output.length;
      terminal.write("\x1b[200~" + SAMPLE + "\x1b[201~");
      await waitFor("•".repeat(SAMPLE.length), pastedOffset);
      assert.equal(requests, 1);
      terminal.write("\r");
      await waitFor("FIXTURE_DONE_1");
      async function startSsh(port: number): Promise<number> {
        const from = output.length;
        terminal.write(`Verify SSH for fixture@127.0.0.1:${port}.\r`);
        await waitFor("Verify SSH authentication once?", from);
        terminal.write("a");
        return from;
      }
      async function submitPassword(from: number): Promise<void> {
        await waitFor("Type or paste password", from);
        terminal.write("\x1b[200~" + password + "\x1b[201~");
        await waitFor("•".repeat(Array.from(password).length), from);
        terminal.write("\r");
      }
      const first = await startSsh(2201);
      await waitFor("Trust this SSH host for this Pi session?", first);
      assert.ok(!output.includes("Type or paste password", first));
      terminal.write("a");
      await submitPassword(first);
      await waitFor("FIXTURE_DONE_3");
      const known = await startSsh(2201);
      await submitPassword(known);
      await waitFor("FIXTURE_DONE_5");
      assert.ok(!output.includes("Trust this SSH host", known));
      await writeFile(changed, "", { flag: "wx" });
      const mismatch = await startSsh(2201);
      await waitFor("FIXTURE_DONE_7");
      assert.ok(!output.includes("Type or paste password", mismatch));
      const decline = await startSsh(2202);
      await waitFor("Trust this SSH host for this Pi session?", decline);
      terminal.write("\x1b");
      await waitFor("FIXTURE_DONE_10");
      assert.ok(!output.includes("Type or paste password", decline));
      assert.equal(requests, 11);
      assert.ok(!hasInput(output));
      const names = await readdir(sessions);
      const session = names.find((name) => name.endsWith(".jsonl"));
      assert.ok(session);
      const history = await readFile(join(sessions, session), "utf8");
      assert.ok(history.includes(SECRET_TOOL));
      assert.ok(!hasInput(history));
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
  65_000,
);
