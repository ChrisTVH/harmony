import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const pkg = fileURLToPath(new URL("../../../", import.meta.url));
const probe = fileURLToPath(new URL("./undo-pi.ts", import.meta.url));

for (const snapshots of [false, true])
  test.skipIf(!piCli || process.platform !== "linux")(
    snapshots
      ? "Pi /undo reviews captured Patch changes, respects cancellation, and restores files"
      : "Pi /undo restores the draft and persists the active branch without changing project files",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "harmony-pi-undo-"));
      const project = join(home, "project");
      const sessions = join(home, ".pi/harmony/sessions");
      const agent = join(home, ".pi/agent");
      const bin = join(home, ".bun/bin");
      const witness = join(home, "undo-witness");
      const journal = join(
        sessions,
        "2026-12-01T00-00-00-000Z_undo-fixture.jsonl",
      );
      const patchFile = join(project, "patch.txt");
      const changedFile = join(project, "operator-edit.txt");
      const timestamp = "2026-12-01T00:00:00.000Z";
      const entries = [
        {
          type: "session",
          version: 3,
          id: "undo-fixture",
          timestamp,
          cwd: project,
        },
        {
          type: "message",
          id: "01000001",
          parentId: null,
          timestamp,
          message: {
            role: "user",
            content: "First turn fixture",
            timestamp: 0,
          },
        },
        {
          type: "message",
          id: "01000002",
          parentId: "01000001",
          timestamp,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Earlier reply fixture" }],
            api: "openai-completions",
            provider: "openai",
            model: "fixture",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: "stop",
            timestamp: 1,
          },
        },
        {
          type: "message",
          id: "01000003",
          parentId: "01000002",
          timestamp,
          message: {
            role: "user",
            content: "Restore this draft fixture",
            timestamp: 2,
          },
        },
        {
          type: "message",
          id: "01000004",
          parentId: "01000003",
          timestamp,
          message: {
            role: "toolResult",
            content: [{ type: "text", text: "A result in the abandoned turn" }],
            toolName: "fixture",
            toolCallId: "fixture-call",
            isError: false,
            timestamp: 3,
          },
        },
      ];
      const env = {
        HOME: home,
        PATH: process.env.PATH,
        TERM: "xterm-256color",
        PI_OFFLINE: "1",
        HARMONY_BIN: harmonyBin,
        UNDO_WITNESS: witness,
        UNDO_PATCH_FIXTURE: snapshots ? "1" : "0",
      };
      const args = [
        "/bin/sh",
        launcher,
        "--session",
        "undo-fixture",
        "--no-mcp",
        "--no-skills",
      ];
      let screen = "";
      await using terminal = new Bun.Terminal({
        cols: 114,
        rows: 34,
        data(_terminal, bytes) {
          screen += Buffer.from(bytes).toString("utf8");
        },
      });
      async function stop(child: {
        exitCode: number | null;
        kill(signal?: NodeJS.Signals): void;
        exited: Promise<number>;
      }) {
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await Promise.race([child.exited, Bun.sleep(1_000)]);
          if (child.exitCode === null) child.kill("SIGKILL");
        }
        await child.exited;
      }
      try {
        await Promise.all(
          [project, sessions, bin].map((folder) =>
            mkdir(folder, { recursive: true, mode: 0o700 }),
          ),
        );
        await mkdir(join(agent, "extensions"), {
          recursive: true,
          mode: 0o700,
        });
        await Promise.all([
          symlink(process.execPath, join(bin, "bun")),
          symlink(piCli!, join(bin, "pi")),
          writeFile(
            join(agent, "settings.json"),
            JSON.stringify({ packages: [pkg] }),
          ),
          writeFile(
            join(agent, "extensions/undo-probe.ts"),
            "export { default } from " + JSON.stringify(probe) + ";\n",
          ),
          writeFile(journal, JSON.stringify(entries[0]) + "\n", {
            mode: 0o600,
          }),
          writeFile(changedFile, "An independent operator edit\n"),
          writeFile(patchFile, "before\n"),
        ]);

        const seed = Bun.spawn([...args, "--mode", "rpc"], {
          cwd: project,
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
          env: { ...env, UNDO_SEED: "1" },
        });
        let markerText = "";
        try {
          const expires = performance.now() + 12_000;
          while (
            !(markerText = await readFile(witness, "utf8").catch(() => "")) &&
            seed.exitCode === null &&
            performance.now() < expires
          )
            await Bun.sleep(30);
          assert.ok(markerText, "Pi did not bind the disposable session");
        } finally {
          await stop(seed);
        }
        await unlink(witness);
        const scope = JSON.parse(markerText);
        const body =
          [
            entries[0],
            scope,
            { ...entries[1], parentId: scope.id },
            ...entries.slice(2),
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n";
        await writeFile(journal, body);
        const child = Bun.spawn([...args, "--tui-mode", "regular"], {
          cwd: project,
          terminal,
          env,
        });
        const wait = async (predicate: () => boolean | Promise<boolean>) => {
          const until = performance.now() + 12_000;
          while (
            !(await predicate()) &&
            child.exitCode === null &&
            performance.now() < until
          )
            await Bun.sleep(30);
          assert.ok(
            await predicate(),
            "Pi /undo output: " + stripVTControlCharacters(screen).slice(-4500),
          );
        };
        try {
          await wait(() =>
            stripVTControlCharacters(screen).includes("UNDO_FIXTURE_READY"),
          );
          await Bun.sleep(400);
          const submit = async (command: string) => {
            terminal.write(command);
            await Bun.sleep(100);
            terminal.write("\r");
          };
          if (snapshots) {
            await submit("/undo-fixture-patch");
            await wait(() =>
              stripVTControlCharacters(screen).includes("UNDO_PATCH_APPLIED"),
            );
            assert.equal(await readFile(patchFile, "utf8"), "after\n");
            assert.equal(
              (
                await stat(
                  join(sessions, ".snapshots", "undo-fixture", "journal.json"),
                )
              ).mode & 0o777,
              0o600,
            );
            await submit("/undo");
            await wait(() =>
              stripVTControlCharacters(screen).includes(
                "Undo these Patch changes?",
              ),
            );
            terminal.write("\x1b");
            await Bun.sleep(200);
            assert.equal(await readFile(patchFile, "utf8"), "after\n");
            assert.doesNotMatch(
              await readFile(journal, "utf8"),
              /"customType":"harmony-undo"/,
            );
            await writeFile(patchFile, "an operator edited this after Patch\n");
            screen = "";
            await submit("/undo");
            await wait(() =>
              stripVTControlCharacters(screen).includes("Patch undo stopped."),
            );
            assert.equal(
              await readFile(patchFile, "utf8"),
              "an operator edited this after Patch\n",
            );
            assert.doesNotMatch(
              await readFile(journal, "utf8"),
              /"customType":"harmony-undo"/,
            );
            await writeFile(patchFile, "after\n");
            screen = "";
            await submit("/undo");
            await wait(() =>
              stripVTControlCharacters(screen).includes(
                "Undo these Patch changes?",
              ),
            );
            terminal.write("\x1b[B\r");
          } else await submit("/undo");
          await wait(() =>
            stripVTControlCharacters(screen).includes(
              snapshots
                ? "Recorded Patch changes reverted."
                : "Files were not reverted",
            ),
          );
          assert.equal(await readFile(patchFile, "utf8"), "before\n");
          await wait(async () =>
            Boolean(await readFile(witness, "utf8").catch(() => "")),
          );
          assert.deepEqual(JSON.parse(await readFile(witness, "utf8")), {
            leaf: "01000002",
            draft: "Restore this draft fixture",
            active: ["user", "assistant"],
          });
          const retained = await readFile(journal, "utf8");
          assert.ok(retained.startsWith(body));
          const marker = JSON.parse(retained.trimEnd().split("\n").at(-1)!);
          assert.equal(marker.customType, "harmony-undo");
          assert.equal(marker.parentId, "01000002");
          assert.equal(marker.data.messageId, "01000003");
          assert.doesNotMatch(
            JSON.stringify(marker.data),
            /Restore this draft fixture/,
          );
          terminal.write("\x15"); // Clear the recovered draft before issuing /quit.
          await Bun.sleep(85);
          terminal.write("/quit");
          await Bun.sleep(85);
          terminal.write("\r");
          await wait(() => child.exitCode === 0);
        } finally {
          await stop(child);
        }

        // Reopen through Pi rather than treating the journal marker as proof
        // on its own. Then undo the first turn and observe the empty context.
        const rpc = Bun.spawn([...args, "--mode", "rpc"], {
          cwd: project,
          env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
        });
        const reader = rpc.stdout
          .pipeThrough(new TextDecoderStream())
          .getReader();
        let buffered = "";
        async function response(id: string) {
          for (;;) {
            const end = buffered.indexOf("\n");
            if (end !== -1) {
              const row = JSON.parse(buffered.slice(0, end));
              buffered = buffered.slice(end + 1);
              if (row.type === "response" && row.id === id) {
                assert.equal(row.success, true);
                return row.data;
              }
              continue;
            }
            const next = await reader.read();
            if (next.done) throw new Error("Pi closed before " + id);
            buffered += next.value;
          }
        }
        const send = (message: object) => {
          rpc.stdin.write(JSON.stringify(message) + "\n");
          rpc.stdin.flush();
        };
        const deadline = setTimeout(() => rpc.kill("SIGKILL"), 18_000);
        try {
          send({ type: "get_messages", id: "reopened" });
          const { messages } = await response("reopened");
          assert.deepEqual(
            messages.map((message: { role: string }) => message.role),
            ["user", "assistant"],
          );
          send({ type: "prompt", id: "undo-first", message: "/undo" });
          await response("undo-first");
          send({ type: "get_messages", id: "empty" });
          assert.deepEqual((await response("empty")).messages, []);
          send({ type: "prompt", id: "undo-empty", message: "/undo" });
          await response("undo-empty");
        } finally {
          clearTimeout(deadline);
          await reader.cancel();
          await stop(rpc);
        }
        const persisted = await readFile(journal, "utf8");
        assert.ok(persisted.startsWith(body));
        assert.equal(
          persisted.match(/"customType":"harmony-undo"/g)?.length,
          2,
        );
        assert.equal(
          await readFile(changedFile, "utf8"),
          "An independent operator edit\n",
        );
        assert.equal(
          (await readdir(sessions)).filter((file) => file.endsWith(".jsonl"))
            .length,
          1,
        );
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    45_000,
  );
