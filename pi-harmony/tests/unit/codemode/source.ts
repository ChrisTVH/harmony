import assert from "node:assert/strict";
import { test } from "bun:test";
import { boundedScript } from "../../../src/codemode/source.ts";

test("Harmony Code Mode bounds the script, deadline and displayed output", () => {
  assert.deepEqual(boundedScript({ code: "return 7;" }), {
    code: "return 7;",
    timeoutMs: 180_000,
    outputBytes: 2000,
    waitMs: 120_000,
    background: false,
  });
  const job = boundedScript({
    code: '// @options: {"background":true,"timeout":50,"timeout_ms":80}\nreturn 1;',
  });
  assert.equal(job.waitMs, 50);
  assert.equal(job.timeoutMs, 80);
  assert.equal(job.background, true);
  assert.equal(job.code, "return 1;");
  for (const code of [
    " ".repeat(32_769),
    "return '\0';",
    '// @options: {"timeout_ms":300001}\nreturn 1;',
    '// @options: {"max_output_tokens":4001}\nreturn 1;',
    '// @options: {"background":1}\nreturn 1;',
    "// @options: {}",
  ])
    assert.throws(() => boundedScript({ code }));
});

test("mediated web admits only bounded declared foreground operations", () => {
  const web = { kind: "fetch", url: "https://example.org/" };
  const source = (options: object): string =>
    "// @options: " + JSON.stringify(options) + "\nreturn await webResult();";
  assert.deepEqual(boundedScript({ code: source({ web }) }).web, web);
  const batch = [web, { kind: "search", query: "public fixture" }];
  assert.deepEqual(boundedScript({ code: source({ web: batch }) }).web, batch);
  for (const options of [
    { web, background: true },
    { web, timeout: 500 },
    { web, repl: true },
    { web, continuation: "async" },
    { web: [] },
    { web: [web, web, web, web] },
    { web: [web], timeout: 50 },
    { web: { ...web, query: "fixture" } },
  ])
    assert.throws(() => boundedScript({ code: source(options) }));
});

test("mediated Patch accepts one literal proposal and no JavaScript or other mode", () => {
  const patch =
    "*** Begin Patch\n*** Add File: note.txt\n+fixture\n*** End Patch";
  const directive = (extra: object = {}, body = ";"): string =>
    "// @options: " + JSON.stringify({ patch, ...extra }) + "\n" + body;
  assert.equal(boundedScript({ code: directive() }).patch, patch);
  assert.throws(() => boundedScript({ code: directive({}, "return 7;") }));
  for (const extra of [
    { background: true },
    { continuation: "async" },
    { repl: true },
    { timeout_ms: 10 },
    { web: { kind: "search", query: "fixture" } },
    { patch: "\0" },
    { patch: "😀".repeat(4097) },
  ])
    assert.throws(() => boundedScript({ code: directive(extra) }));
});

test("mediated Terminal requires a bounded literal command and no other mode", () => {
  const terminal = "printf fixture";
  const code = (extra: object = {}, body = ";"): string =>
    "// @options: " + JSON.stringify({ terminal, ...extra }) + "\n" + body;
  assert.equal(boundedScript({ code: code() }).terminal, terminal);
  assert.throws(() => boundedScript({ code: code({}, "return 0;") }));
  for (const options of [
    { background: true },
    { patch: "patch" },
    { web: { kind: "search", query: "fixture" } },
    { continuation: "async" },
    { repl: true },
    { timeout_ms: 8000 },
    { terminal: "\0" },
    { terminal: "  " },
    { terminal: "é".repeat(1025) },
  ])
    assert.throws(() => boundedScript({ code: code(options) }));
});

test("Code Mode delegation takes one literal assignment and no other capabilities", () => {
  const agent = {
    kind: "agent",
    agent: "reader",
    task: "Summarize.",
    files: ["note.txt"],
  };
  const input = (options: object, body = ";"): { code: string } => ({
    code: "// @options: " + JSON.stringify(options) + "\n" + body,
  });
  assert.deepEqual(boundedScript(input({ delegate: agent })).delegate, agent);
  for (const other of [
    { background: true },
    { repl: true },
    { continuation: "async" },
    { patch: "literal" },
    { terminal: "literal" },
    { web: { kind: "search", query: "test" } },
  ]) {
    assert.throws(() => boundedScript(input({ delegate: agent, ...other })));
  }
  assert.throws(() =>
    boundedScript(input({ delegate: { ...agent, kind: "model" } })),
  );
  assert.throws(() => boundedScript(input({ delegate: agent }, "return 1;")));
});

test("ephemeral workers require a literal follow-up and admit at most two snapshots", () => {
  const worker = {
    kind: "worker",
    agent: "reader",
    task: "Read the notes.",
    followup: "Check the report.",
    files: ["a.txt", "b.txt"],
  };
  const parse = (delegate: object): unknown =>
    boundedScript({
      code: "// @options: " + JSON.stringify({ delegate }) + "\n;",
    }).delegate;
  assert.deepEqual(parse(worker), worker);
  assert.throws(() => parse({ ...worker, files: ["a.txt", "b.txt", "c.txt"] }));
  assert.throws(() => parse({ ...worker, followup: "" }));
});
