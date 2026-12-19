import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindAttachmentTransport } from "../../../src/attachments/transport.ts";

const model = {
  baseUrl: "https://mock.invalid/v1",
  provider: "test",
  id: "test",
  api: "openai-completions",
};
const marker = "internal attachment fixture";
const body = {
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "prompt" },
        { type: "text", text: marker },
      ],
    },
  ],
};
function setup(effective: typeof model) {
  let outbound = 0;
  let invokePayload: (() => Promise<unknown>) | undefined;
  let callback = 0;
  let seen:
    | {
        context: typeof body;
        options: { maxRetries?: number; cacheRetention?: string };
      }
    | undefined;
  type Options = {
    sessionId: string;
    onPayload(payload: unknown, actual: unknown): Promise<unknown>;
    maxRetries?: number;
    cacheRetention?: string;
  };
  class Runtime {
    async streamSimple(
      _model: unknown,
      context: typeof body,
      options: Options,
    ) {
      seen = { context, options };
      invokePayload = () => options.onPayload({}, effective);
      const payload = await invokePayload();
      outbound++;
      return payload;
    }
  }
  const opts = {
    sessionId: "session",
    async onPayload(payload: unknown, _actual: unknown) {
      callback++;
      return payload;
    },
  };
  const runtime = new Runtime();
  const registry = { runtime } as unknown as ExtensionContext["modelRegistry"];
  const release = bindAttachmentTransport(
    registry,
    "session",
    marker,
    model,
    () => {},
  );
  assert.ok(release);
  return {
    runtime,
    opts,
    release,
    status: () => ({ outbound, callback, seen }),
    payload: () => invokePayload!(),
  };
}

test("attachments check effective recipient and strip the marker before transport", async () => {
  const fixture = setup(model);
  try {
    await fixture.runtime.streamSimple(model, body, fixture.opts);
    const { outbound, callback, seen } = fixture.status();
    assert.equal(outbound, 1);
    assert.equal(callback, 1);
    assert.equal(seen?.options.cacheRetention, "none");
    assert.equal(seen?.options.maxRetries, 0);
    assert.ok(!JSON.stringify(seen?.context).includes(marker));
    assert.throws(
      () => fixture.runtime.streamSimple(model, body, fixture.opts),
      /does not match/,
    );
  } finally {
    fixture.release();
  }
});

test("a changed authenticated endpoint or missing marker stops before sending", async () => {
  const fixture = setup({ ...model, baseUrl: "https://unexpected.invalid" });
  try {
    assert.throws(
      () => fixture.runtime.streamSimple(model, { messages: [] }, fixture.opts),
      /removed/,
    );
    await assert.rejects(
      fixture.runtime.streamSimple(model, body, fixture.opts),
      /recipient changed/,
    );
    assert.equal(fixture.status().callback, 0);
    assert.equal(fixture.status().outbound, 0);
  } finally {
    fixture.release();
  }
});

test("one attachment approval admits only one in-flight payload hook", async () => {
  const fixture = setup(model);
  let finish!: () => void;
  const pause = new Promise<void>((resolve) => {
    finish = resolve;
  });
  try {
    const first = fixture.runtime.streamSimple(model, body, {
      ...fixture.opts,
      async onPayload() {
        await pause;
        return {};
      },
    });
    const repeated = fixture.payload();
    finish();
    await assert.rejects(repeated, /No attachments were sent/);
    await first;
    assert.equal(fixture.status().outbound, 1);
  } finally {
    finish();
    fixture.release();
  }
});
