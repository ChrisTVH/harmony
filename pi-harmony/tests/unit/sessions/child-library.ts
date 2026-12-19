import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { childLibrary } from "../../../src/sessions/children/library.ts";

const ESC = "\x1b";

const name = "2026-12-18T12-00-00-000Z_primary.jsonl";
const row = (id: string) => ({
  id,
  title: "Same title",
  provider: "fixture",
  model: "model",
  thinking: "off",
  round: 1,
  acknowledgmentId: "proof-id",
  acknowledgmentDigest: "1".repeat(64),
});

async function fixture(
  run: (args: {
    ctx: ExtensionCommandContext;
    home: string;
    file: string;
    signal: AbortSignal;
    setLeaf(leaf: string | null): void;
    abort(): void;
    setEntries(entries: { type: string }[]): void;
  }) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "harmony-child-library-"));
  const root = join(home, ".pi", "harmony", "sessions");
  const cwd = join(home, "project");
  const file = join(root, name);
  let leaf: string | null = "parent-leaf";
  let entries = [{ type: "message" }];
  const controller = new AbortController();
  const ctx = {
    cwd,
    sessionManager: {
      getSessionFile: () => file,
      getLeafId: () => leaf,
      getSessionId: () => "primary",
      getSessionDir: () => root,
      getHeader: () => ({ id: "primary", cwd }),
      getCwd: () => cwd,
      getEntries: () => entries,
    },
  } as unknown as ExtensionCommandContext;
  try {
    await mkdir(root, { mode: 0o700, recursive: true });
    await run({
      ctx,
      home,
      file,
      signal: controller.signal,
      setLeaf: (value) => {
        leaf = value;
      },
      abort: () => controller.abort(),
      setEntries: (value) => {
        entries = value;
      },
    });
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}

test.skipIf(process.platform !== "linux")(
  "fresh child branch is empty without swallowing a real parent proof failure",
  () =>
    fixture(async ({ ctx, home, file, signal, setLeaf, setEntries }) => {
      let checked = 0;
      const deps = {
        async listChildSessions() {
          checked++;
          throw new Error("fixture proof failure");
        },
        async openChildHistory() {
          assert.fail("no child selected");
        },
      };
      setLeaf(null);
      assert.match(
        (await childLibrary(ctx, home, signal, () => true, deps)).empty!,
        /No completed/,
      );
      setLeaf("model");
      setEntries([{ type: "model_change" }]);
      assert.match(
        (await childLibrary(ctx, home, signal, () => true, deps)).empty!,
        /No completed/,
      );
      assert.equal(checked, 0);
      setEntries([{ type: "message" }]);
      assert.match(
        (await childLibrary(ctx, home, signal, () => true, deps)).empty!,
        /could not be verified/,
      );
      setEntries([{ type: "session_info" }]);
      await writeFile(file, "not a real journal");
      assert.match(
        (await childLibrary(ctx, home, signal, () => true, deps)).empty!,
        /could not be verified/,
      );
      assert.equal(checked, 2);
    }),
);

test.skipIf(process.platform !== "linux")(
  "child history loads only for the chosen row and is not delivered across branch changes",
  () =>
    fixture(async ({ ctx, home, signal, setLeaf }) => {
      const rows = [row("child-one"), row("child-two")];
      const read: string[] = [];
      const deps = {
        async listChildSessions() {
          return rows;
        },
        async openChildHistory(
          _ctx: unknown,
          _home: unknown,
          selected: ReturnType<typeof row>,
        ) {
          read.push(selected.id);
          if (selected === rows[1]) setLeaf("another-branch");
          return [
            { role: "assistant" as const, content: "reply\u001b[2J\u202e" },
          ];
        },
      };
      const menu = await childLibrary(ctx, home, signal, () => true, deps);
      assert.deepEqual(read, []);
      const [one, two] = menu.rows;
      assert.ok(one && "load" in one && two && "load" in two);
      const child = await one.load(signal);
      assert.deepEqual(read, ["child-one"]);
      const page = child.rows[0];
      assert.ok(page && "branch" in page);
      assert.match(page.branch.body![0]!, /reply\\u\{1b\}.*\\u\{202e\}/u);
      assert.doesNotMatch(
        page.branch.body![0]!,
        new RegExp(String.raw`[${ESC}\u202e]`, "u"),
      );
      await assert.rejects(two.load(signal), /primary session changed/u);
      assert.deepEqual(read, ["child-one", "child-two"]);
    }),
);

test.skipIf(process.platform !== "linux")(
  "recent messages come first without reversing pages within a message",
  () =>
    fixture(async ({ ctx, home, signal }) => {
      const lines = Array.from({ length: 12 }, (_, index) => "line " + index);
      const menu = await childLibrary(ctx, home, signal, () => true, {
        async listChildSessions() {
          return [row("child")];
        },
        async openChildHistory() {
          return [
            { role: "user" as const, content: "prompt" },
            { role: "assistant" as const, content: lines.join("\n") },
          ];
        },
      });
      const first = menu.rows[0];
      assert.ok(first && "load" in first);
      const history = await first.load(signal);
      assert.deepEqual(
        history.rows.map((item) => item.label),
        [
          "Turn 1 · Reply · 1/3",
          "Turn 1 · Reply · 2/3",
          "Turn 1 · Reply · 3/3",
          "Turn 1 · Prompt",
        ],
      );
      assert.deepEqual(
        history.rows
          .slice(0, 3)
          .flatMap((item) => ("branch" in item ? item.branch.body : [])),
        lines,
      );
    }),
);

test.skipIf(process.platform !== "linux")(
  "cancelled child loads stop before selected history is read",
  () =>
    fixture(async ({ ctx, home, signal, abort }) => {
      const deps = {
        async listChildSessions() {
          return [row("child")];
        },
        async openChildHistory() {
          assert.fail("view was cancelled");
        },
      };
      const menu = await childLibrary(ctx, home, signal, () => true, deps);
      const first = menu.rows[0];
      assert.ok(first && "load" in first);
      abort();
      await assert.rejects(first.load(new AbortController().signal), {
        name: "AbortError",
      });
    }),
);
