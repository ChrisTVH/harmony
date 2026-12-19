import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  physicalDestination,
  recipientLabel,
  restrictedDelivery,
} from "../../../src/interaction/delivery.ts";
import { fixtureModel } from "../../fixtures/pi.ts";
import {
  hasLegacyReadContent,
  sanitizeReadError,
} from "../../../src/read/delivery.ts";

test("a reviewed result is delivered at most once even with duplicate receipts", () => {
  const model = fixtureModel("A", ["text"]);
  const destination = physicalDestination(model);
  assert.ok(destination);
  const ctx = { model, sessionManager: { getLeafId: () => "branch" } };
  const delivery = restrictedDelivery("marker", "withheld", () => true);
  const content = [{ type: "text", text: "reviewed fixture" }] as const;
  const receipt = delivery.stage(ctx, "read", "call", destination, [
    ...content,
  ]);
  const message = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "call",
    ...receipt,
  };
  const projected = delivery.project(
    [message, { ...message, content: [...content] }],
    ctx,
  );
  assert.equal(projected?.[0]?.content[0]?.text, "reviewed fixture");
  assert.equal(projected?.[1]?.content[0]?.text, "withheld");
  assert.equal(delivery.project([message], ctx), undefined);
});

test("a receipt from an earlier turn cannot consume the current receipt with the same call ID", async () => {
  const model = fixtureModel("A", ["text"]);
  const destination = physicalDestination(model);
  assert.ok(destination);
  const ctx = { model, sessionManager: { getLeafId: () => "branch" } };
  const delivery = restrictedDelivery("marker", "withheld", () => true);
  const message = (text: string) => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: "reused",
    ...delivery.stageChecked(
      ctx,
      "read",
      "reused",
      destination,
      [{ type: "text", text }],
      async () => {},
    ),
  });
  const old = message("old");
  const live = message("live");
  assert.deepEqual(
    (await delivery.projectChecked([old, live], ctx))?.map(
      (item) => item.content[0]?.text,
    ),
    ["withheld", "live"],
  );
  assert.equal(await delivery.projectChecked([live], ctx), undefined);
});

test("invalid receipts and destination changes do not disclose reviewed content", () => {
  const model = fixtureModel("A", ["text"]);
  const destination = physicalDestination(model);
  assert.ok(destination);
  const ctx = { model, sessionManager: { getLeafId: () => "branch" } };
  const delivery = restrictedDelivery("marker", "withheld", () => true);
  const fixture = [{ type: "text", text: "private fixture" }] as const;
  const create = () => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: "call",
    ...delivery.stage(ctx, "read", "call", destination, [...fixture]),
  });
  const receipt = create();
  const invalid = { ...receipt, details: { marker: 5 }, content: [...fixture] };
  const projected = delivery.project([invalid, receipt], ctx);
  assert.deepEqual(
    projected?.map((item) => item.content[0]?.text),
    ["withheld", "withheld"],
  );
  const next = create();
  const switched = { ...ctx, model: fixtureModel("B", ["text"]) };
  assert.equal(
    delivery.project([next], switched)?.[0]?.content[0]?.text,
    "withheld",
  );
  assert.equal(delivery.project([next], ctx), undefined);
  assert.equal(
    physicalDestination({ ...model, baseUrl: "file:///tmp" }),
    undefined,
  );
});

test("read retains only exact diagnostics and still redacts legacy errors carrying source", () => {
  const message = {
    role: "toolResult",
    toolName: "harmony_read",
    isError: true,
    content: [{ type: "text", text: "private source" }],
  };
  assert.equal(hasLegacyReadContent(message), true);
  const diagnostic = sanitizeReadError(message);
  assert.ok(diagnostic);
  assert.doesNotMatch(JSON.stringify(diagnostic), /private source/);
  assert.equal(hasLegacyReadContent({ ...message, ...diagnostic }), false);
  assert.equal(
    hasLegacyReadContent({ ...message, details: diagnostic.details }),
    true,
  );
  assert.equal(
    hasLegacyReadContent({ ...message, ...diagnostic, isError: false }),
    true,
  );
  const missing = {
    ...message,
    details: {},
    content: [{ type: "text", text: "Tool harmony_read not found" }],
  };
  assert.equal(hasLegacyReadContent(missing), false);
  assert.equal(
    hasLegacyReadContent({
      ...missing,
      content: [...missing.content, ...message.content],
    }),
    true,
  );
  assert.equal(
    hasLegacyReadContent({
      ...missing,
      details: { unexpected: "private source" },
    }),
    true,
  );
});

test("recipient labels distinguish endpoints on the same origin without showing private URL components", () => {
  const model = fixtureModel("A", ["text"]);
  const a = physicalDestination({
    ...model,
    baseUrl:
      "https://example.test/team-a/private-path?key=private-query#private-fragment",
  });
  const b = physicalDestination({
    ...model,
    baseUrl:
      "https://example.test/team-b/private-path?key=private-query#private-fragment",
  });
  assert.ok(a && b);
  assert.equal(recipientLabel(a), recipientLabel({ ...a }));
  assert.notEqual(recipientLabel(a), recipientLabel(b));
  assert.match(
    recipientLabel(a),
    /https:\/\/example\.test, route [0-9a-f]{16}/,
  );
  assert.doesNotMatch(
    recipientLabel(a),
    /team-a|private-path|private-query|private-fragment/,
  );
  assert.equal(
    physicalDestination({
      ...model,
      baseUrl: "https://user:password@example.test/v1",
    }),
    undefined,
  );
});

test("a checked delivery cannot release a replaced receipt", async () => {
  const model = fixtureModel("A", ["text"]);
  const destination = physicalDestination(model);
  assert.ok(destination);
  const ctx = { model, sessionManager: { getLeafId: () => "branch" } };
  const delivery = restrictedDelivery("marker", "withheld", () => true);
  const gate = Promise.withResolvers<void>();
  const content = [{ type: "text", text: "restricted fixture" }] as const;
  const old = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "old",
    ...delivery.stageChecked(
      ctx,
      "read",
      "old",
      destination,
      [...content],
      () => gate.promise,
    ),
  };
  const projected = delivery.projectChecked([old], ctx);
  const fresh = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "new",
    ...delivery.stageChecked(
      ctx,
      "read",
      "new",
      destination,
      [...content],
      async () => {},
    ),
  };
  gate.resolve();
  assert.doesNotMatch(
    JSON.stringify((await projected) ?? [old]),
    /restricted fixture/,
  );
  assert.equal(
    (await delivery.projectChecked([fresh], ctx))?.[0]?.content[0]?.text,
    "restricted fixture",
  );
  assert.equal(await delivery.projectChecked([fresh], ctx), undefined);
});

test("read distinguishes a missing workspace and an invalid workspace path from approval", () => {
  const cases = [
    [
      "workspace_required: /tmp/PRIVATE-DIAGNOSTIC",
      "workspace_required",
      /no file approval was requested.*HARMONY_READ_ROOT/,
    ],
    [
      "invalid_request: Use a relative workspace path without parent components or .git.",
      "text_path_required",
      /standalone interactive harmony_read.*exact absolute path and no other options/,
    ],
  ] as const;
  for (const [text, code, guidance] of cases) {
    const event = {
      role: "toolResult",
      toolName: "harmony_read",
      isError: true,
      content: [{ type: "text", text }],
    };
    const result = sanitizeReadError(event);
    assert.equal(result?.details.harmony_read_diagnostic, code);
    assert.match(result?.content[0]?.text ?? "", guidance);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-DIAGNOSTIC/);
    assert.equal(hasLegacyReadContent({ ...event, ...result }), false);
  }
});

test("read reports safe decoder diagnostics without retaining raw error text", () => {
  for (const code of [
    "raster_unavailable",
    "document_decoder_unavailable",
    "image_timeout",
    "document_timeout",
    "image_output_limit",
    "pdf_unavailable",
    "pdf_timeout",
    "pdf_output_limit",
  ]) {
    const message = {
      role: "toolResult",
      toolName: "harmony_view",
      isError: true,
      content: [{ type: "text", text: code + ": /tmp/PRIVATE-DIAGNOSTIC" }],
    };
    const result = sanitizeReadError(message);
    assert.equal(result?.details.harmony_read_diagnostic, code);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-DIAGNOSTIC/u);
    assert.equal(hasLegacyReadContent({ ...message, ...result }), false);
  }
});

test("clearing a staged receipt notifies its owner once", async () => {
  const model = fixtureModel("A", ["text"]);
  const destination = physicalDestination(model);
  assert.ok(destination);
  const ctx = { model, sessionManager: { getLeafId: () => "branch" } };
  const delivery = restrictedDelivery("marker", "withheld", () => true);
  let discarded = 0;
  let projected = 0;
  const content = [{ type: "text" as const, text: "private fixture" }];
  const stage = (id: string) => ({
    role: "toolResult",
    toolName: "report",
    toolCallId: id,
    ...delivery.stageChecked(
      ctx,
      "report",
      id,
      destination,
      content,
      async () => {},
      undefined,
      () => {
        projected++;
      },
      () => {
        discarded++;
      },
    ),
  });
  const abandoned = stage("old");
  delivery.clear(ctx);
  delivery.clear(ctx);
  assert.equal(discarded, 1);
  assert.equal(projected, 0);
  assert.equal(await delivery.projectChecked([abandoned], ctx), undefined);
  await delivery.projectChecked([stage("new")], ctx);
  delivery.clear(ctx);
  assert.equal(discarded, 1);
  assert.equal(projected, 1);
});
