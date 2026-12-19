import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scopedSecondaryWeb } from "../../../src/agents/delegation/scoped-web.ts";
import { HarmonyError, type request } from "../../../src/transport/request.ts";

const url = "https://example.org/";
const context = { sessionManager: {} } as ExtensionContext;
const permit = async () => {};
const approve = async () => "once" as const;
async function withWeb(fn: () => Promise<void>) {
  const env = process.env;
  const binary = env.HARMONY_BIN;
  const enabled = env.HARMONY_WEBFETCH_ENABLED;
  env.HARMONY_BIN = process.execPath;
  env.HARMONY_WEBFETCH_ENABLED = "1";
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries({
      HARMONY_BIN: binary,
      HARMONY_WEBFETCH_ENABLED: enabled,
    })) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
}

test("secondary Web rechecks that the feature is still enabled after awaiting policy", () =>
  withWeb(async () => {
    const backend: typeof request = async () =>
      assert.fail("The revoked resource must not reach the backend.");
    const scope = scopedSecondaryWeb([url], [], backend);
    assert.ok(scope);
    await assert.rejects(
      scope.execute(
        context,
        "Fixture",
        "web.fetch",
        url,
        new AbortController().signal,
        async () => {
          await Promise.resolve();
          process.env.HARMONY_WEBFETCH_ENABLED = "0";
        },
        approve,
      ),
      /no longer assigned/u,
    );
    assert.equal(scope.hasDispatch(), false);
  }));

test("aborting an in-flight secondary Web request forwards cancellation and does not retry", () =>
  withWeb(async () => {
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    let sends = 0;
    const backend: typeof request = async (operation, _cwd, signal) => {
      if (operation === "webfetch.prepare") return { url };
      assert.equal(operation, "webfetch.get");
      assert.equal(signal, controller.signal);
      sends++;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        dispatched.resolve();
      });
    };
    const scope = scopedSecondaryWeb([url], [], backend);
    assert.ok(scope);
    const result = scope.execute(
      context,
      "Fixture",
      "web.fetch",
      url,
      controller.signal,
      permit,
      approve,
    );
    const rejected = assert.rejects(result, { name: "AbortError" });
    await dispatched.promise;
    controller.abort();
    await rejected;
    assert.deepEqual(
      await scope.execute(
        context,
        "Fixture",
        "web.fetch",
        url,
        new AbortController().signal,
        permit,
        approve,
      ),
      { status: "web_already_requested" },
    );
    assert.equal(sends, 1);
  }));

test("ordinary Web failure returns a bounded receipt, not the backend message or another send", () =>
  withWeb(async () => {
    let sends = 0;
    const scope = scopedSecondaryWeb([url], [], async (operation) => {
      if (operation === "webfetch.prepare") return { url };
      sends++;
      throw new HarmonyError(
        "fixture",
        "http_status",
        "SYNTHETIC_SERVER_DETAILS",
      );
    });
    assert.ok(scope);
    const signal = new AbortController().signal;
    assert.deepEqual(
      await scope.execute(
        context,
        "Fixture",
        "web.fetch",
        url,
        signal,
        permit,
        approve,
      ),
      { status: "web_fetch_unavailable" },
    );
    assert.deepEqual(
      await scope.execute(
        context,
        "Fixture",
        "web.fetch",
        url,
        signal,
        permit,
        approve,
      ),
      { status: "web_already_requested" },
    );
    assert.equal(sends, 1);
  }));

test("concurrent Web admissions cannot duplicate a review or exceed the assignment budget", () =>
  withWeb(async () => {
    const urls = [url, url + "one", url + "two"];
    const gate = Promise.withResolvers<void>();
    let checked = 0;
    let prepared = 0;
    let reviews = 0;
    const scope = scopedSecondaryWeb(
      urls,
      [],
      async (operation, _cwd, _signal, options) => {
        assert.equal(operation, "webfetch.prepare");
        prepared++;
        const params: unknown = options?.params;
        assert.ok(
          typeof params === "object" && params !== null && "url" in params,
        );
        return { url: params.url };
      },
    );
    assert.ok(scope);
    const signal = new AbortController().signal;
    const request = (resource: string) =>
      scope.execute(
        context,
        "Fixture",
        "web.fetch",
        resource,
        signal,
        async () => {
          if (++checked <= 4) await gate.promise;
        },
        async () => {
          reviews++;
        },
      );
    const pending = [
      request(url),
      request(url),
      request(urls[1]!),
      request(urls[2]!),
    ];
    gate.resolve();
    assert.deepEqual(await Promise.all(pending), [
      { status: "web_not_approved" },
      { status: "web_already_requested" },
      { status: "web_not_approved" },
      { status: "web_review_limit" },
    ]);
    assert.equal(prepared, 2);
    assert.equal(reviews, 2);
    assert.equal(scope.hasDispatch(), false);
  }));

test("a retained Web reader exposes exactly the bounded receipt and cannot read after retirement", () =>
  withWeb(async () => {
    const text = "a".repeat(4095) + "é!";
    let requests = 0;
    const backend: typeof request = async (operation) => {
      if (operation === "webfetch.prepare") return { url };
      requests++;
      return {
        url,
        content_type: "text/plain",
        text,
        trust: "untrusted_external",
        offset: 0,
        next_offset: null,
        total_bytes: Buffer.byteLength(text),
      };
    };
    const scope = scopedSecondaryWeb([url], [], backend, true);
    assert.ok(scope);
    const signal = new AbortController().signal;
    assert.deepEqual(scope.approvedForCode(), []);
    const receipt = await scope.execute(
      context,
      "Fixture",
      "web.fetch",
      url,
      signal,
      permit,
      approve,
    );
    assert.deepEqual(receipt, {
      kind: "untrusted_web_fetch",
      url,
      text: "a".repeat(4095),
      truncated: true,
    });
    const [input] = scope.approvedForCode();
    assert.ok(input);
    assert.equal(await input.read(signal), (receipt as { text: string }).text);
    scope.discardCodeInputs();
    assert.deepEqual(scope.approvedForCode(), []);
    await assert.rejects(input.read(signal), /discarded/u);
    assert.equal(scope.hasDispatch(), true);
    assert.equal(requests, 1);
  }));
