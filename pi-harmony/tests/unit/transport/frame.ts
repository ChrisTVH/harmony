import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  decodeResponse,
  encodeRequest,
  MAX_LINE_BYTES,
} from "../../../src/transport/frame.ts";

test("the transport applies the byte limit to the whole UTF-8 envelope", () => {
  const empty = JSON.stringify({ id: "session-1", status: "ok", result: "" });
  const body = "🦀".repeat(
    Math.floor((MAX_LINE_BYTES - Buffer.byteLength(empty)) / 4),
  );
  const start = JSON.stringify({ id: "session-1", status: "ok", result: body });
  const remainder = MAX_LINE_BYTES - Buffer.byteLength(start);
  const value = body + "x".repeat(remainder);
  const binary = Buffer.from(
    JSON.stringify({ id: "session-1", status: "ok", result: value }),
  );
  assert.equal(binary.length, MAX_LINE_BYTES);
  assert.deepEqual(decodeResponse(binary, "session-1"), {
    id: "session-1",
    status: "ok",
    result: value,
  });
  assert.equal(
    decodeResponse(Buffer.concat([binary, Buffer.from(" ")]), "session-1")
      .status,
    "oversized",
  );

  const encoded = encodeRequest("short", "demo", undefined, true, "Fixture");
  assert.equal(
    encoded,
    '{"id":"short","version":1,"operation":"demo","require_policy":true}\n',
  );
  assert.throws(
    () => encodeRequest("short", "demo", value, false, "Fixture"),
    /exceeds 65536 bytes/,
  );
});

test("response decoding rejects invalid UTF-8, malformed JSON and multiple frames", () => {
  const valid = Buffer.from('{"id":"short","status":"ok","result":null}');
  for (const malformed of [
    Buffer.from([0xff]),
    Buffer.from("{"),
    Buffer.concat([valid, Buffer.from("\n"), valid]),
  ])
    assert.equal(decodeResponse(malformed, "short").status, "invalid");
});
