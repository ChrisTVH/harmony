import { strictPreferences } from "../../fixtures/preferences.ts";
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
import { test } from "bun:test";
import { Type } from "typebox";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { PATCH_STATUS_ENTRY } from "../../../src/codemode/effects/patch/patch-status.ts";

const Wire = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});
const marker = "PRIVATE_NEIGHBOR_FIXTURE";
const proposal =
  "*** Begin Patch\n*** Update File: note.txt\n@@\n-first\n+new-first\n@@\n-before\n+after\n*** End Patch";
const untouched = "first\n" + marker + "\nbefore\n";
const changed = "new-first\n" + marker + "\nafter\n";
const externalEdit = "first\noperator kept this edit\nbefore\n";

for (const variant of [
  "disabled",
  "denied",
  "cancel",
  "stale",
  "apply",
  "status",
  "before-dispatch",
  "before-receipt",
  "unverified-receipt",
] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi mediates one explicit Code Mode patch: ${variant}`,
    async () => {
      assert.ok(piCli);
      const box = await mkdtemp(join(tmpdir(), "harmony-code-patch-"));
      const cwd = join(box, "project"),
        home = join(box, "home"),
        sessions = join(box, "sessions");
      const file = join(cwd, "note.txt");
      const interrupted =
        variant === "before-dispatch" || variant === "before-receipt";
      const unverified = variant === "unverified-receipt";
      const applies =
        variant === "apply" ||
        variant === "status" ||
        variant === "before-receipt" ||
        unverified;
      const journaled =
        variant === "status" ||
        variant === "cancel" ||
        interrupted ||
        unverified;
      const recoveryNotice =
        interrupted || unverified ? "outcome unknown;" : "applied";
      const code =
        "// @options: " + JSON.stringify({ patch: proposal }) + "\n;";
      let failure: unknown;
      let phase = 0;
      let reported = false;
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          assert.doesNotMatch(raw, new RegExp(marker, "u"));
          const wire = checked(Wire, JSON.parse(raw));
          const turn = phase++;
          if (turn === 0)
            assert.ok(
              wire.tools?.some(
                (tool) => tool.function.name === "harmony_execute",
              ),
            );
          if (
            turn === 1 &&
            (applies || variant === "stale" || variant === "denied")
          ) {
            const expected = applies
              ? /reviewed patch was applied/u
              : variant === "stale"
                ? /stale.*No files were changed/u
                : /Patch not applied/u;
            assert.match(
              checked(Type.String(), wire.messages.at(-1)?.content),
              expected,
            );
            reported = true;
          }
          const frame = (delta: object, finish: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "patch-fixture",
              object: "chat.completion.chunk",
              model: wire.model,
              created: 1,
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
            (turn === 0
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "reviewed-patch",
                        type: "function",
                        function: {
                          name: "harmony_execute",
                          arguments: JSON.stringify({ code }),
                        },
                      },
                    ],
                  },
                  null,
                ) + frame({}, "tool_calls")
              : frame({ role: "assistant", content: "Done." }, null) +
                frame({}, "stop")) + "data: [DONE]\n\n",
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
        await strictPreferences(home);
        await writeFile(file, untouched);
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const cli = piCli;
        const launch = (journal?: string) =>
          spawn(
            process.execPath,
            [
              cli,
              "--mode",
              "rpc",
              "--no-extensions",
              "--no-builtin-tools",
              "--no-skills",
              "--no-context-files",
              "--session-dir",
              sessions,
              ...(journal ? ["--session", journal] : []),
              "-e",
              fileURLToPath(new URL("./patch-status-pi.ts", import.meta.url)),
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
                HARMONY_READ_ROOT: cwd,
                HARMONY_CODEMODE: "1",
                HARMONY_CODEMODE_PATCH: variant === "disabled" ? "0" : "1",
                HARMONY_APPLY_PATCH_TRUSTED: "1",
                HARMONY_APPLY_PATCH_ROOT: cwd,
                HARMONY_CODEMODE_PATCH_STATUS: journaled ? "1" : "0",
                ...((interrupted || unverified) && !journal
                  ? { HARMONY_PATCH_FIXTURE_CUT: variant }
                  : {}),
                HARMONY_ROLES_FIXTURE_ORIGIN:
                  "http://127.0.0.1:" + address.port,
                HARMONY_PERMISSION_RULES: JSON.stringify({
                  profile: "scripts",
                  ...(variant === "denied"
                    ? {
                        hard_deny: [
                          {
                            action: "patch.apply",
                            effect: "deny",
                            resource: "note.txt",
                          },
                        ],
                      }
                    : {}),
                  profiles: {
                    scripts: [
                      { action: "patch.apply", effect: "allow", resource: "*" },
                      { action: "read", effect: "allow", resource: "*" },
                    ],
                  },
                }),
              },
            },
          );
        const child = launch();
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 20_000);
        const lines = createInterface({ input: child.stdout });
        const send = (value: object): void => {
          child.stdin.write(JSON.stringify(value) + "\n");
        };
        let pages = 0;
        let settled = false;
        let sawRemoved = false;
        let sawAdded = false;
        let reviewNeighbor = false;
        let receiptWarning = false;
        try {
          send({ type: "prompt", message: "Review the fixture patch." });
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (
              event?.type === "extension_ui_request" &&
              line.includes('"method":"notify"')
            ) {
              receiptWarning ||= line.includes(
                "saved receipt could not be verified",
              );
            } else if (event?.type === "extension_ui_request") {
              pages++;
              assert.ok(event.options && event.id);
              sawRemoved ||= line.includes("-before");
              sawAdded ||= line.includes("+after");
              reviewNeighbor ||= line.includes(marker);
              assert.equal(await readFile(file, "utf8"), untouched);
              const value =
                variant === "cancel" ? "Cancel" : event.options.at(-1);
              assert.ok(value);
              if (variant === "stale" && value === "Apply exactly this plan")
                await writeFile(file, externalEdit);
              send({ type: "extension_ui_response", id: event.id, value });
            } else assert.doesNotMatch(line, new RegExp(marker, "u"));
            if (event?.type === "agent_settled") {
              settled = true;
              break;
            }
          }
          if (failure) throw failure;
          if (interrupted) {
            await closed;
            assert.equal(child.signalCode, "SIGKILL");
            assert.equal(
              phase,
              1,
              "An interrupted patch does not return a model result.",
            );
          } else assert.ok(settled);
          if (
            !interrupted &&
            (applies || variant === "stale" || variant === "denied")
          )
            assert.ok(reported);
          if (applies || variant === "stale")
            assert.ok(sawRemoved && sawAdded && reviewNeighbor);
          assert.equal(
            pages > 0,
            variant !== "disabled" && variant !== "denied",
          );
          assert.equal(receiptWarning, unverified);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
        assert.equal(
          await readFile(file, "utf8"),
          applies ? changed : variant === "stale" ? externalEdit : untouched,
        );
        for (const session of (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        )) {
          const path = join(sessions, session);
          const saved = await readFile(path, "utf8");
          assert.doesNotMatch(saved, new RegExp(marker, "u"));
          const receipts = saved
            .split("\n")
            .filter((line) =>
              line.includes('"customType":"' + PATCH_STATUS_ENTRY + '"'),
            );
          assert.equal(
            receipts.length,
            variant === "status" ? 2 : interrupted || unverified ? 1 : 0,
          );
          if (variant !== "status" && !interrupted && !unverified) continue;
          assert.match(receipts[0] ?? "", /"state":"intent"/u);
          if (!interrupted && !unverified)
            assert.match(receipts[1] ?? "", /"state":"applied"/u);
          for (const receipt of receipts)
            assert.doesNotMatch(receipt, /note\.txt|before|after|approval/u);
          const priorCalls = phase;
          async function inspect(): Promise<void> {
            const reader = launch(path);
            const exited = once(reader, "close");
            const kill = setTimeout(() => reader.kill("SIGKILL"), 15_000);
            const rows = createInterface({ input: reader.stdout });
            let found = false;
            try {
              reader.stdin.write(
                JSON.stringify({
                  type: "prompt",
                  message: "/harmony codemode patch-status",
                }) + "\n",
              );
              for await (const line of rows) {
                if (
                  line.includes("notify") &&
                  new RegExp("[a-f0-9-]{36} " + recoveryNotice, "u").test(line)
                ) {
                  found = true;
                  break;
                }
              }
            } finally {
              rows.close();
              reader.stdin.end();
              await exited;
              clearTimeout(kill);
            }
            assert.ok(found, "No saved Patch status was shown on reopening.");
          }
          await Promise.all([inspect(), inspect()]);
          assert.equal(
            phase,
            priorCalls,
            "Status reads must not reach the provider.",
          );
          assert.equal(await readFile(path, "utf8"), saved);
          assert.equal(
            await readFile(file, "utf8"),
            applies ? changed : untouched,
          );
        }
      } finally {
        server.close();
        server.closeAllConnections();
        await rm(box, { recursive: true, force: true });
      }
    },
    45_000,
  );
}
