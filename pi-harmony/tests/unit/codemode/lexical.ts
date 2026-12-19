import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { runLexicalCell } from "../../../src/codemode/repl/lexical-runtime.ts";
import { openLexicalCell } from "../../../src/codemode/repl/lexical-store.ts";
import { boundedScript } from "../../../src/codemode/source.ts";

test.skipIf(process.platform !== "linux")(
  "lexical checkpoints preserve closures after reopen without replaying prior cells",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "harmony-lexical-repl-"));
    try {
      const first = SessionManager.create(cwd, join(cwd, "sessions"));
      const root = first.appendMessage({
        role: "user",
        content: "Fixture",
        timestamp: 0,
      });
      const model = {
        provider: "fixture",
        id: "model",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
      };
      async function open(manager: SessionManager, modelId = model.id) {
        return openLexicalCell(
          {
            appendEntry(type: string, data?: unknown) {
              manager.appendCustomEntry(type, data);
            },
          },
          { cwd, model: { ...model, id: modelId }, sessionManager: manager },
          "profile-fixture",
          () => {},
          cwd,
        );
      }
      async function run(manager: SessionManager, code: string) {
        const cell = await open(manager);
        const result = await runLexicalCell(
          boundedScript({ code: '// @options: {"repl":"lexical"}\n' + code }),
          cell.snapshot,
          new AbortController().signal,
        );
        if (result.ok) await cell.save(result.snapshot);
        return result;
      }
      const a = await run(
        first,
        "let n = 0; const step = () => ++n; class Box { value() { return n; } }; step();",
      );
      assert.ok(a.ok);
      assert.equal(a.output, "1");
      const file = first.getSessionFile();
      assert.ok(file);
      const second = SessionManager.open(file);
      const b = await run(
        second,
        "step(); [new Box().value(), typeof tools, typeof fetch, typeof process];",
      );
      assert.ok(b.ok);
      assert.deepEqual(JSON.parse(b.output), [
        2,
        "undefined",
        "undefined",
        "undefined",
      ]);
      assert.equal((await open(second, "other-model")).snapshot, undefined);
      const failed = await run(second, 'n = 999; throw new Error("fixture");');
      assert.equal(failed.ok, false);
      const third = SessionManager.open(file);
      const c = await run(third, "n;");
      assert.ok(c.ok);
      assert.equal(c.output, "2");
      const accessor = await run(
        third,
        "const a = []; Object.defineProperty(a, 0, { get() { ++n; return 9; } }); a;",
      );
      assert.ok(accessor.ok);
      assert.equal(accessor.output, '["[Accessor]"]');
      const circular = await run(
        third,
        "const circle = {}; circle.self = circle; circle;",
      );
      assert.ok(circular.ok);
      assert.equal(circular.output, "[Object]");
      const bigint = await run(third, "42n;");
      assert.ok(bigint.ok);
      assert.equal(bigint.output, "42n");
      const bounded = await run(third, "new Array(1000000);");
      assert.ok(bounded.ok);
      assert.ok(bounded.output.length < 512);
      assert.match(bounded.output, /Preview limit/u);
      const unchanged = await run(third, "n;");
      assert.ok(unchanged.ok);
      assert.equal(unchanged.output, "2");
      third.branch(root);
      third.appendCustomEntry("fixture-sibling");
      assert.equal((await open(third)).snapshot, undefined);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
  30_000,
);

test("lexical cells reject background execution", () => {
  assert.throws(
    () =>
      boundedScript({
        code: '// @options: {"repl":"lexical","background":true}\n1;',
      }),
    /foreground/u,
  );
});
