import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseSessionRpcEvent } from "../../fixtures/rpc.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi Terminal scopes offline approvals and reviews every scoped network command",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-terminal-wire-"));
    const project = join(home, "project");
    const harmony = join(home, ".pi", "harmony");
    try {
      await mkdir(project, { mode: 0o700 });
      await mkdir(harmony, { recursive: true, mode: 0o700 });
      await writeFile(
        join(harmony, "preferences.toml"),
        'version = 1\n[approvals]\nmode = "permissive"\n[tools.terminal]\nsystem_toolchain = true\n',
        { mode: 0o600 },
      );
      const backend = join(home, "backend");
      const log = join(home, "network-starts");
      await writeFile(log, "", { mode: 0o600 });
      const fixture = fileURLToPath(
        new URL("./mock-network-backend.ts", import.meta.url),
      );
      const sh = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(
        backend,
        `#!/bin/sh
if [ "$#" -gt 0 ] || [ "$HARMONY_TERMINAL_MODE" != isolated ]; then
  exec ${sh(harmonyBin)} "$@"
fi
exec ${sh(process.execPath)} ${sh(fixture)}
`,
        { mode: 0o700 },
      );
      const child = spawn(
        process.execPath,
        [
          piCli,
          "--mode",
          "rpc",
          "--no-session",
          "--no-extensions",
          "--no-mcp",
          "--no-skills",
          "--no-prompt-templates",
          "--agent-dir",
          join(home, "pi-agent"),
          "-e",
          fileURLToPath(new URL("./grants-pi.ts", import.meta.url)),
        ],
        {
          cwd: project,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            PI_OFFLINE: "1",
            HARMONY_BIN: backend,
            FIXTURE_BACKEND: harmonyBin,
            FIXTURE_NETWORK_LOG: log,
            HARMONY_READ_ROOT: project,
            HARMONY_TERMINAL_ROOT: project,
            HARMONY_TERMINAL_MODE: "isolated",
            HARMONY_TERMINAL_FILES: "[]",
            HARMONY_TERMINAL_PROJECT_PREFERENCES: "1",
            HARMONY_PERMISSION_RULES: JSON.stringify({
              profile: "fixture",
              profiles: {
                fixture: [
                  { action: "terminal.exec", resource: "*", effect: "ask" },
                  { action: "web.fetch", resource: "*", effect: "ask" },
                  {
                    action: "terminal.observe",
                    resource: "*",
                    effect: "allow",
                  },
                ],
              },
            }),
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const closed = once(child, "close");
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 30_000);
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      const lines = createInterface({ input: child.stdout });
      const events = lines[Symbol.asyncIterator]();
      const send = (wire: object) =>
        child.stdin.write(JSON.stringify(wire) + "\n");
      try {
        for (const step of [
          "once-first",
          "save",
          "reuse",
          "network-with-saved",
          "revoke",
          "once-after-revoke",
          "network-cancel",
          "network-first",
          "network-repeat",
          "network-other",
        ]) {
          let choices = 0;
          let review = "";
          let done = false;
          let answered = false;
          send({
            type: "prompt",
            id: step,
            message: "/fixture-terminal-grants " + step,
          });
          for (;;) {
            const next = await events.next();
            if (next.done)
              throw new Error(
                "Pi closed before checking " + step + ": " + stderr,
              );
            const event = parseSessionRpcEvent(next.value);
            if (!event) continue;
            if (event.type === "extension_error")
              assert.fail(event.error ?? next.value);
            if (
              event.method === "notify" &&
              event.message === "TERMINAL_GRANT_CHECKED " + step
            )
              done = true;
            if (event.method === "notify" && event.notifyType === "error")
              assert.fail(event.message ?? "Pi fixture failed.");
            if (event.method === "select") {
              assert.notEqual(
                step,
                "reuse",
                "A saved grant opened a fresh review",
              );
              const options = event.options ?? [];
              review += event.title ?? "";
              if (step.startsWith("network-")) {
                assert.ok(
                  !options.includes("Save this exact command for the project"),
                );
              }
              const choice = options.includes("Next page")
                ? "Next page"
                : step === "save"
                  ? "Save this exact command for the project"
                  : step === "revoke"
                    ? options.includes("Revoke")
                      ? "Revoke"
                      : options.find((option) =>
                          option.includes("terminal.exec"),
                        )
                    : step === "network-cancel" || step === "network-with-saved"
                      ? "Cancel"
                      : "Allow exactly this action";
              assert.ok(
                choice && options.includes(choice),
                JSON.stringify(options),
              );
              choices++;
              send({
                type: "extension_ui_response",
                id: event.id,
                value: choice,
              });
            }
            if (event.type === "response" && event.id === step) {
              assert.equal(event.success, true, event.error ?? stderr);
              answered = true;
            }
            if (done && answered) break;
          }
          if (step !== "reuse") assert.ok(choices > 0);
          if (step.startsWith("network-")) {
            assert.match(review, /git --version/u);
            assert.ok(
              review.includes(
                step === "network-other"
                  ? "http://example.org"
                  : "https://registry.npmjs.org",
              ),
              review,
            );
          }
          const requests = (await readFile(log, "utf8"))
            .trim()
            .split("\n")
            .filter(Boolean);
          assert.equal(
            requests.length,
            step === "network-first"
              ? 1
              : step === "network-repeat"
                ? 2
                : step === "network-other"
                  ? 3
                  : 0,
          );
          if (step === "network-other")
            assert.deepEqual(requests, ["once", "once", "once"]);
        }
      } finally {
        clearTimeout(watchdog);
        lines.close();
        child.stdin.end();
        child.kill("SIGTERM");
        await closed;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  35_000,
);
