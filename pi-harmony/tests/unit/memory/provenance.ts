import assert from "node:assert/strict";
import { test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerMemoryCapture } from "../../../src/memory/capture.ts";
import type { MemoryClient } from "../../../src/memory/client.ts";

const statement = "Remember: detail=brief";

function fixture() {
  const hooks = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  const pi = {
    on: (
      name: string,
      fn: (event: unknown, ctx: ExtensionContext) => unknown,
    ) => hooks.set(name, fn),
  } as unknown as ExtensionAPI;
  const pendingInspection =
    Promise.withResolvers<Awaited<ReturnType<MemoryClient["inspectMany"]>>>();
  const inspected = Promise.withResolvers<void>();
  let reviews = 0;
  let writes = 0;
  const ctx = {
    cwd: "/fixture",
    hasUI: true,
    sessionManager: { getSessionId: () => "session", getLeafId: () => "leaf" },
    ui: {
      notify: () => {},
      select: async () => {
        reviews++;
        return "Save stated preferences";
      },
    },
  } as unknown as ExtensionContext;
  const client = {
    inspectMany: (slots: Parameters<MemoryClient["inspectMany"]>[0]) => {
      assert.deepEqual(slots, ["detail"]);
      inspected.resolve();
      return pendingInspection.promise;
    },
    capture: async () => {
      writes++;
      return 1;
    },
  } as unknown as MemoryClient;
  registerMemoryCapture(
    pi,
    client,
    () => true,
    (_ctx, error) => {
      throw error;
    },
  );
  const emit = (name: string, event?: unknown) => hooks.get(name)!(event, ctx);
  const input = (source = "rpc", text = statement) =>
    emit("input", { source, text });
  const start = (prompt = statement) =>
    emit("before_agent_start", {
      messageType: "user",
      prompt,
      systemPromptOptions: {},
    });
  const settle = () => {
    emit("agent_before_settle", { outcome: "completed" });
    return emit("agent_settled", { aborted: false });
  };
  return {
    emit,
    input,
    start,
    settle,
    inspected,
    pendingInspection,
    counts: () => [reviews, writes],
  };
}

test("a generated prompt or a changed submitted message cannot start a stated capture", async () => {
  for (const source of ["extension", "rpc"]) {
    const f = fixture();
    f.input(
      source,
      source === "rpc" ? "a different operator message" : statement,
    );
    f.start();
    f.pendingInspection.resolve(new Map());
    await f.settle();
    assert.deepEqual(f.counts(), [0, 0]);
  }
});

test("a model switch or newer input cancels an unfinished capture even when the branch did not change", async () => {
  for (const interruption of ["input", "model_select", "none"]) {
    const f = fixture();
    f.input();
    f.start();
    const review = f.settle();
    await f.inspected.promise;
    if (interruption === "input")
      f.input("interactive", "a new operator message");
    if (interruption === "model_select") f.emit("model_select");
    f.pendingInspection.resolve(new Map());
    await review;
    assert.deepEqual(f.counts(), interruption === "none" ? [1, 1] : [0, 0]);
  }
});
