import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { Type } from "typebox";
import { runContinuation } from "../../../src/codemode/continuations/continuation.ts";
import { boundedScript } from "../../../src/codemode/source.ts";
import { checked } from "../../fixtures/pi.ts";

const Ticket = Type.Object({ id: Type.String(), state: Type.String() });
const Output = Type.Object({
  id: Type.String(),
  state: Type.Literal("completed"),
  output: Type.String(),
});
const Stamp = Type.Tuple([Type.Number(), Type.String()]);

test.skipIf(process.platform !== "linux")(
  "a continuation restores a suspended frame and reuses the committed local status",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-continuation-"));
    try {
      const first = SessionManager.create(home, join(home, "sessions"));
      const initial = first.appendMessage({
        role: "user",
        content: "Fixture",
        timestamp: 0,
      });
      const model = {
        provider: "fixture",
        id: "worker",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
      };
      let calls = 0;
      let backendFails = false;
      function run(
        manager: SessionManager,
        mode: string,
        code = ";",
        check = (): void => {},
        modelId = model.id,
      ) {
        return runContinuation(
          {
            appendEntry(type, data) {
              manager.appendCustomEntry(type, data);
            },
          },
          {
            cwd: home,
            sessionManager: manager,
            model: { ...model, id: modelId },
          },
          "fixture-policy",
          boundedScript({
            code:
              "// @options: " +
              JSON.stringify({ continuation: mode }) +
              "\n" +
              code,
          }),
          check,
          new AbortController().signal,
          async () => {
            calls++;
            if (backendFails)
              throw new Error("Synthetic backend interruption.");
            return "fixture-ready";
          },
          home,
        );
      }
      const source =
        'const stamp = Date.now(); const response = yield "harmony_status"; return [stamp, response];';
      const ticket = checked(Ticket, await run(first, "start", source));
      assert.equal(ticket.state, "checkpointed");
      assert.equal(calls, 0);
      const beforeResume = Date.now();
      await setTimeout(30);
      const file = first.getSessionFile();
      assert.ok(file);
      assert.deepEqual(
        await run(
          SessionManager.open(file),
          "list",
          ";",
          () => {},
          "other-model",
        ),
        [],
      );
      assert.equal(calls, 0);
      const shelf = join(home, ".pi", "harmony", "codemode", "continuations");
      const session = (await readdir(shelf))[0];
      assert.ok(session);
      const directory = join(shelf, session, ticket.id);
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      await assert.rejects(
        () =>
          run(SessionManager.open(file), ticket.id, ";", () => {
            if (existsSync(join(directory, "result")))
              throw new Error("Stop after the durable receipt.");
          }),
        /durable receipt/u,
      );
      assert.equal(calls, 1);
      const restored = checked(
        Output,
        await run(SessionManager.open(file), ticket.id),
      );
      const [stamp, response] = checked(Stamp, JSON.parse(restored.output));
      assert.ok(
        stamp <= beforeResume,
        "The generator prelude did not execute again.",
      );
      assert.equal(response, "fixture-ready");
      assert.deepEqual(
        await run(SessionManager.open(file), ticket.id),
        restored,
      );
      assert.equal(calls, 1);
      assert.doesNotMatch(
        await readFile(file, "utf8"),
        /"encoded"|fixture-ready|seal-key/u,
      );
      const sessionShelf = join(shelf, session);
      const before = readdirSync(sessionShelf).length;
      await assert.rejects(
        () =>
          run(SessionManager.open(file), "async", "return 1;", () => {
            if (readdirSync(sessionShelf).length > before)
              throw new Error("Stop before publishing.");
          }),
        /before publishing/u,
      );
      assert.equal(readdirSync(sessionShelf).length, before);
      const uncertain = checked(
        Ticket,
        await run(SessionManager.open(file), "start", source),
      );
      backendFails = true;
      await assert.rejects(
        () => run(SessionManager.open(file), uncertain.id),
        /backend interruption/u,
      );
      assert.equal(
        checked(Ticket, await run(SessionManager.open(file), uncertain.id))
          .state,
        "indeterminate",
      );
      assert.equal(calls, 2);
      const sibling = SessionManager.open(file);
      sibling.branch(initial);
      assert.deepEqual(await run(sibling, "list"), []);
      assert.equal(calls, 2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  45_000,
);

test("continuation directives cannot opt into ordinary background or REPL execution", () => {
  assert.throws(
    () =>
      boundedScript({
        code: '// @options: {"continuation":"start","background":true}\nreturn 1;',
      }),
    /cannot be combined/u,
  );
  assert.throws(
    () =>
      boundedScript({
        code: '// @options: {"continuation":"list"}\nreturn 1;',
      }),
    /empty statement/u,
  );
});

test.skipIf(process.platform !== "linux")(
  "ordinary await scripts reuse ordered durable receipts after reopening Pi",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-async-continuation-"));
    try {
      const first = SessionManager.create(home, join(home, "sessions"));
      first.appendMessage({ role: "user", content: "Fixture", timestamp: 0 });
      const file = first.getSessionFile();
      assert.ok(file);
      const model = {
        provider: "fixture",
        id: "worker",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
      };
      const calls: string[] = [];
      let loseReceipt = false;
      function run(manager: SessionManager, mode: string, code = ";") {
        return runContinuation(
          {
            appendEntry(type, data) {
              manager.appendCustomEntry(type, data);
            },
          },
          { cwd: home, sessionManager: manager, model },
          "fixture-policy",
          boundedScript({
            code:
              "// @options: " +
              JSON.stringify({ continuation: mode }) +
              "\n" +
              code,
          }),
          () => {},
          new AbortController().signal,
          async (id) => {
            calls.push(id);
            if (loseReceipt) throw new Error("Synthetic async interruption.");
            return "receipt-" + calls.length;
          },
          home,
        );
      }
      const script =
        "const start = Date.now(); const first = await tools.harmony_status({}); " +
        "const second = await tools.harmony_status({}); return [start, first, second];";
      const initial = checked(Ticket, await run(first, "async", script));
      assert.equal(initial.state, "checkpointed");
      assert.deepEqual(calls, []);
      const beforeFirstResume = Date.now();
      await setTimeout(25);
      const paused = checked(
        Type.Object({
          state: Type.Literal("checkpointed"),
          confirmed: Type.Literal(1),
        }),
        await run(SessionManager.open(file), initial.id),
      );
      assert.equal(paused.confirmed, 1);
      assert.deepEqual(calls, [initial.id + "/1"]);
      const completed = checked(
        Output,
        await run(SessionManager.open(file), initial.id),
      );
      const [started, one, two] = checked(
        Type.Tuple([Type.Number(), Type.String(), Type.String()]),
        JSON.parse(completed.output),
      );
      assert.ok(started <= beforeFirstResume);
      assert.deepEqual([one, two], ["receipt-1", "receipt-2"]);
      assert.deepEqual(
        await run(SessionManager.open(file), initial.id),
        completed,
      );
      assert.deepEqual(calls, [initial.id + "/1", initial.id + "/2"]);

      const parallel = checked(
        Ticket,
        await run(
          SessionManager.open(file),
          "async",
          "return await Promise.all([tools.harmony_status({}), tools.harmony_status({})]);",
        ),
      );
      await assert.rejects(
        () => run(SessionManager.open(file), parallel.id),
        /one read-only call at a time/u,
      );
      assert.equal(calls.length, 2);
      const uncertain = checked(
        Ticket,
        await run(SessionManager.open(file), "async", script),
      );
      loseReceipt = true;
      await assert.rejects(
        () => run(SessionManager.open(file), uncertain.id),
        /async interruption/u,
      );
      assert.equal(
        checked(Ticket, await run(SessionManager.open(file), uncertain.id))
          .state,
        "indeterminate",
      );
      assert.deepEqual(calls, [
        initial.id + "/1",
        initial.id + "/2",
        uncertain.id + "/1",
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  45_000,
);
