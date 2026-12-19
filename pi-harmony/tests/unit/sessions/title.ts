import assert from "node:assert/strict";
import { test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  cleanSessionTitle,
  confirmedTitleInput,
  generateSessionTitle,
  newTitleTools,
  titleInput,
  titleObservers,
  titleToolContinuation,
} from "../../../src/sessions/title.ts";
import { stageAttachmentTitle } from "../../../src/attachments/title-proof.ts";
import { registerSessionTitles } from "../../../extensions/host/session-titles.ts";

test("title input and display are bounded and plain", () => {
  assert.equal(titleInput("/skill:fixture"), undefined);
  assert.equal(titleInput(" !echo example"), undefined);
  assert.equal([...titleInput("😀".repeat(3_000))!].length, 2_000);
  assert.equal(
    cleanSessionTitle("“Plan\x1b de\u202emigración”\nextra"),
    "Plan de migración",
  );
  assert.equal([...cleanSessionTitle("😀".repeat(85))!].length, 80);
});

test("title scheduling honors source, session and a manual rename during the request", async () => {
  type Handler = (event: object, ctx: ExtensionContext) => unknown;
  const hooks = new Map<string, Handler>();
  const names: string[] = [];
  const pi = {
    on(event: string, handler: Handler) {
      hooks.set(event, handler);
    },
    setSessionName(name: string) {
      names.push(name);
    },
  } as unknown as ExtensionAPI;
  const keys = [
    "HARMONY_REQUIRE_READ_ROOT",
    "HARMONY_PRIMARY_AGENT",
    "HARMONY_MCP_ONLY",
  ] as const;
  const previous = keys.map((key) => process.env[key]);
  const observers: NonNullable<Awaited<ReturnType<typeof titleObservers>>> =
    new WeakMap();
  const signals: AbortSignal[] = [];
  const titlePrompts: string[] = [];
  let raw = "Name a safe fixture";
  let physicalText = raw,
    observedText = raw;
  let resolve: (name: string) => void = () => {};
  let inspect: Parameters<
    NonNullable<Parameters<typeof registerSessionTitles>[3]>
  >[2];
  try {
    process.env.HARMONY_REQUIRE_READ_ROOT = "1";
    process.env.HARMONY_PRIMARY_AGENT = "harmony";
    delete process.env.HARMONY_MCP_ONLY;
    registerSessionTitles(
      pi,
      async (_registry, _model, prompt, signal) => {
        titlePrompts.push(prompt);
        signals.push(signal);
        return await new Promise<string>((done) => {
          resolve = done;
        });
      },
      async () => observers,
      (_registry, _id, record) => {
        inspect = record;
        record(
          {
            model: "fixture",
            messages: [{ role: "user", content: physicalText }],
          },
          {
            provider: "fixture",
            id: "fixture",
            api: "openai-completions",
            baseUrl: "https://example.invalid",
          },
          [],
        );
        return () => {};
      },
    );
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
  let id = "session-a";
  let parentSession: string | undefined;
  const manager = {
    getSessionId: () => id,
    getSessionFile: () => "/disposable/session.jsonl",
    getLeafId: () => "leaf",
    getHeader: () => ({ parentSession }),
    getEntries: () => [],
  };
  const ctx = {
    mode: "tui",
    model: {
      provider: "fixture",
      id: "fixture",
      api: "openai-completions",
      baseUrl: "https://example.invalid",
    },
    sessionManager: manager,
    isIdle: () => true,
  } as unknown as ExtensionContext;
  const emit = (name: string, event = {}) => hooks.get(name)?.(event, ctx);
  const turn = (
    source: string,
    beforeEnd?: () => void,
    submitted = raw,
    stage?: () => void,
  ) => {
    emit("input", { source, text: raw });
    stage?.();
    emit("before_agent_start", { messageType: "user", prompt: submitted });
    observers.get(manager)?.record(
      {
        model: "fixture",
        messages: [{ role: "user", content: observedText }],
      },
      () => true,
    );
    beforeEnd?.();
    emit("agent_end", {
      messages: [
        {
          role: "assistant",
          stopReason: "stop",
          provider: "fixture",
          api: "openai-completions",
          model: "fixture",
        },
      ],
    });
  };
  await emit("session_start", { reason: "startup" });
  turn("extension");
  assert.equal(signals.length, 0);
  id = "session-b";
  parentSession = "parent";
  await emit("session_start", { reason: "new" });
  turn("interactive");
  assert.equal(signals.length, 0);
  id = "session-c";
  parentSession = undefined;
  await emit("session_start", { reason: "new" });
  turn("interactive");
  assert.equal(signals.length, 1);
  emit("session_info_changed", { name: "Manual title" });
  assert.equal(signals[0]?.aborted, true);
  resolve("Should not be applied");
  await Bun.sleep(0);
  assert.deepEqual(names, []);
  id = "session-d";
  await emit("session_start", { reason: "new" });
  turn("interactive");
  assert.equal(signals.length, 2);
  resolve("One natural title");
  await Bun.sleep(0);
  turn("interactive");
  assert.equal(signals.length, 2);
  assert.deepEqual(names, ["One natural title"]);
  const imageSuffix = {
    role: "user",
    content: [
      { type: "text", text: "Attached image(s) from tool result:" },
      {
        type: "image_url",
        image_url: { url: "data:image/png;base64,fixture" },
      },
    ],
  };
  const batch = (...ids: string[]) => ({
    model: "fixture",
    messages: [
      ...ids.map((id) => ({ role: "tool", tool_call_id: id })),
      imageSuffix,
    ],
  });
  const emitRound = (
    payload: ReturnType<typeof batch>,
    nativeIds: string[],
  ) => {
    observers.get(manager)?.record(payload, () => true);
    inspect(payload, ctx.model, nativeIds);
  };
  id = "session-e";
  await emit("session_start", { reason: "new" });
  turn("interactive", () => emitRound(batch("a"), []));
  assert.equal(
    signals.length,
    2,
    "a genuine user row with matching image syntax isn't native tool proof",
  );
  id = "session-f";
  await emit("session_start", { reason: "new" });
  turn("interactive", () => {
    emitRound(batch("a", "b"), ["a", "b"]);
    emitRound(batch("a"), ["a"]);
  });
  assert.equal(
    signals.length,
    2,
    "replaying any member of a batch prevents naming",
  );
  id = "session-g";
  await emit("session_start", { reason: "new" });
  turn("interactive", () => emitRound(batch("a", "b"), ["a"]));
  assert.equal(
    signals.length,
    2,
    "the transformed tool batch must match the native tool IDs",
  );

  const excerpt = "😀".repeat(2_000);
  raw = excerpt + " original suffix";
  for (const [index, [physical, observed]] of [
    [excerpt, raw],
    [raw, excerpt],
    [raw, raw],
  ].entries()) {
    id = `long-input-${index}`;
    physicalText = physical!;
    observedText = observed!;
    await emit("session_start", { reason: "new" });
    turn("interactive");
    assert.equal(
      signals.length,
      index === 2 ? 3 : 2,
      "both observers must verify the entire suffix",
    );
  }
  assert.equal(titlePrompts.at(-1), excerpt);
  resolve("Long input");
  await Bun.sleep(0);
  assert.equal(names.at(-1), "Long input");

  const reference = 'Reference: "path/private-attachment.md"';
  raw = "Summarize ⟦private-attachment.md⟧ for a beginner";
  physicalText = observedText = "Summarize " + reference + " for a beginner";
  id = "reference-title";
  await emit("session_start", { reason: "new" });
  turn("interactive", undefined, physicalText, () =>
    stageAttachmentTitle(ctx, raw, physicalText, "Summarize for a beginner"),
  );
  assert.equal(titlePrompts.at(-1), "Summarize for a beginner");
  resolve("Beginner summary");
  await Bun.sleep(0);
  assert.equal(names.at(-1), "Beginner summary");

  id = "ref-mismatch";
  await emit("session_start", { reason: "new" });
  turn("interactive", undefined, physicalText, () =>
    stageAttachmentTitle(ctx, raw, reference, "An unproven transformation"),
  );
  assert.equal(signals.length, 4);

  id = "actual-attachment";
  await emit("session_start", { reason: "new" });
  turn("interactive", undefined, physicalText, () =>
    stageAttachmentTitle(ctx, raw, physicalText, undefined),
  );
  assert.equal(signals.length, 4);
  raw = physicalText = observedText = "Add one more detail";
  turn("interactive");
  assert.equal(signals.length, 5);
  assert.equal(titlePrompts.at(-1), raw);
  resolve("Additional detail");
  await Bun.sleep(0);
});

test("title authorization requires exact user text in a recognized provider payload", () => {
  const part = {
    role: "user",
    content: [{ type: "input_text", text: "clean" }],
  };
  assert.equal(
    confirmedTitleInput({ model: "a", input: [part] }, "a", "clean"),
    true,
  );
  for (const [payload, prompt] of [
    [{ model: "a", input: [part] }, "clean marker"],
    [{ model: "other", input: [part] }, "clean"],
    [{ model: "a", input: [{ ...part, role: "system" }] }, "clean"],
    [
      {
        model: "a",
        input: [{ ...part, content: [...part.content, { type: "image" }] }],
      },
      "clean",
    ],
    [{ model: "a", query: "clean" }, "clean"],
  ] as const)
    assert.equal(confirmedTitleInput(payload, "a", prompt), false);
});

test("title continuations require a tool result from the expected model", () => {
  const input = [
    {
      type: "function_call_output",
      call_id: "call_fixture",
      output: "private",
    },
  ];
  assert.deepEqual(
    titleToolContinuation({ model: "fixture", input }, "fixture"),
    ["call_fixture"],
  );
  assert.equal(
    titleToolContinuation({ model: "other", input }, "fixture"),
    undefined,
  );
  assert.equal(
    titleToolContinuation(
      { model: "fixture", input: [{ ...input[0], type: "function_call" }] },
      "fixture",
    ),
    undefined,
  );
  assert.deepEqual(
    titleToolContinuation(
      {
        model: "fixture",
        messages: [{ role: "tool", tool_call_id: "call_chat" }],
      },
      "fixture",
    ),
    ["call_chat"],
  );
});

test("title transport is single-shot and rechecks permission immediately before disclosure", async () => {
  let current = true;
  let checked = false;
  const registry = {
    streamSimple(
      _model: unknown,
      _context: unknown,
      opts: {
        transport: string;
        maxRetries: number;
        disableContinuation: boolean;
        cacheRetention: string;
        onPayload: () => void;
      },
    ) {
      assert.equal(opts.transport, "sse");
      assert.equal(opts.maxRetries, 0);
      assert.equal(opts.disableContinuation, true);
      assert.equal(opts.cacheRetention, "none");
      current = false;
      assert.throws(opts.onPayload, /scope changed/u);
      checked = true;
      return { result: async () => ({ stopReason: "aborted", content: [] }) };
    },
  } as unknown as ExtensionContext["modelRegistry"];
  await generateSessionTitle(
    registry,
    {
      provider: "fixture",
      id: "fixture",
      api: "openai-completions",
      baseUrl: "https://example.invalid",
    } as NonNullable<ExtensionContext["model"]>,
    "fixture",
    new AbortController().signal,
    () => current,
  );
  assert.ok(checked);
});

test("an auth-rerouted or unobserved provider cannot receive the title input", async () => {
  const model = {
    provider: "fixture",
    id: "fixture",
    api: "openai-completions",
    baseUrl: "https://fixture.invalid",
  };
  const marker = "unshared private fixture";
  let checked = false;
  const registry = {
    streamSimple(
      _model: unknown,
      ctx: { messages: { content: string }[] },
      opts: { onPayload: (payload: unknown, model: unknown) => unknown },
    ) {
      assert.ok(!JSON.stringify(ctx).includes(marker));
      const payload = {
        model: model.id,
        messages: [{ role: "user", content: ctx.messages[0]!.content }],
      };
      assert.throws(
        () =>
          opts.onPayload(payload, {
            ...model,
            baseUrl: "https://other.invalid",
          }),
        /scope changed/u,
      );
      checked = true;
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "bogus title" }],
        }),
      };
    },
  } as unknown as ExtensionContext["modelRegistry"];
  assert.equal(
    await generateSessionTitle(
      registry,
      model as NonNullable<ExtensionContext["model"]>,
      marker,
      new AbortController().signal,
      () => true,
    ),
    undefined,
  );
  assert.ok(checked);
});

test("tool proof rejects replay, including a nonadjacent repeat", () => {
  const ids = new Set<string>();
  assert.equal(newTitleTools(ids, ["a", "b"]), true);
  assert.equal(newTitleTools(ids, ["c"]), true);
  assert.equal(newTitleTools(ids, ["a", "d"]), false);
  assert.deepEqual([...ids], ["a", "b", "c"]);
});

test("Responses permits one native effort update after a tool result but not a new user", () => {
  const tool = {
    type: "function_call_output",
    call_id: "call",
    output: "private",
  };
  const config = { type: "configuration_update", reasoning: { effort: "low" } };
  const check = (...input: object[]) =>
    titleToolContinuation({ model: "fixture", input }, "fixture");
  assert.deepEqual(check(tool, config), ["call"]);
  assert.equal(
    check(tool, { role: "user", content: "new" }, config),
    undefined,
  );
  assert.equal(check(tool, config, config), undefined);
});

test("Responses title authorization replaces only the user row before the effort suffix", async () => {
  const model = {
    provider: "fixture",
    id: "fixture",
    api: "openai-responses",
    baseUrl: "https://fixture.invalid",
  };
  const effort = { type: "configuration_update", reasoning: { effort: "low" } };
  const row = (text: string) => ({
    role: "user",
    content: [{ type: "input_text", text }],
  });
  assert.ok(
    confirmedTitleInput(
      { model: model.id, input: [row("prompt"), effort] },
      model.id,
      "prompt",
    ),
  );
  assert.ok(
    !confirmedTitleInput(
      {
        model: model.id,
        input: [row("prompt"), { ...effort, content: "new" }],
      },
      model.id,
      "prompt",
    ),
  );
  const registry = {
    streamSimple(
      _model: unknown,
      ctx: { messages: { content: string }[] },
      opts: { onPayload: (payload: unknown, model: unknown) => unknown },
    ) {
      const payload = {
        model: model.id,
        input: [row(ctx.messages[0]!.content), effort],
      };
      assert.deepEqual(opts.onPayload(payload, model), {
        ...payload,
        input: [row('{"request":"prompt"}'), effort],
      });
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "Topic" }],
        }),
      };
    },
  } as unknown as ExtensionContext["modelRegistry"];
  assert.equal(
    await generateSessionTitle(
      registry,
      model as NonNullable<ExtensionContext["model"]>,
      "prompt",
      new AbortController().signal,
      () => true,
    ),
    "Topic",
  );
});
