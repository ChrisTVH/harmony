import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  terminalNetworkOrigins,
  supportsTerminalNetwork,
} from "../../../src/terminal/network.ts";
import { parseTerminalReview } from "../../../src/terminal/schema.ts";
const origins = ["http://example.org", "https://registry.npmjs.org"];
test("system Terminal requires explicit network intent and canonical public origins", () => {
  assert.equal(terminalNetworkOrigins(true, false, undefined), undefined);
  assert.equal(terminalNetworkOrigins(false, undefined, undefined), undefined);
  assert.deepEqual(
    terminalNetworkOrigins(true, true, origins.toReversed()),
    origins,
  );
  for (const flag of [undefined, null, 0, "true", "false"])
    assert.throws(() => terminalNetworkOrigins(true, flag, origins));
  assert.throws(() => terminalNetworkOrigins(false, true, origins));
  assert.throws(() => terminalNetworkOrigins(true, false, origins));
  for (const value of [
    undefined,
    [],
    [origins[0], origins[0]],
    new Array(9).fill(origins[0]),
    ["http://localhost"],
    ["http://127.0.0.1"],
    ["https://example.org/"],
    ["https://example.org:8443"],
    ["https://user@example.org"],
    ["http://example.org?file=1"],
    ["https://*.example.org"],
    ["ftp://example.org"],
  ])
    assert.throws(() => terminalNetworkOrigins(true, true, value));
});
test("network review requires matching capability, system toolchain, exact manifest and fresh review", () => {
  assert.equal(supportsTerminalNetwork({}), false);
  assert.equal(
    supportsTerminalNetwork({ terminal_network: "scoped-proxy-v1" }),
    true,
  );
  const fields = {
    command: "git --version",
    cwd: "/project",
    shell: "sh" as const,
    tty: false,
    timeout_ms: 5000,
  };
  const expected = {
    ...fields,
    isolatedFiles: [],
    toolchain: "system" as const,
    networkOrigins: origins,
  };
  const isolation = {
    mode: "bubblewrap-v1",
    files: [],
    toolchain: "system",
    network_origins: origins,
  };
  const result = {
    ...fields,
    ticket: "a-b-review-1",
    review_required: true,
    isolation,
  };
  assert.deepEqual(parseTerminalReview(result, expected), result);
  for (const alt of [undefined, [], origins.toReversed(), origins.slice(1)])
    assert.throws(() =>
      parseTerminalReview(
        { ...result, isolation: { ...isolation, network_origins: alt } },
        expected,
      ),
    );
  assert.throws(() =>
    parseTerminalReview({ ...result, review_required: false }, expected),
  );
  assert.throws(() =>
    parseTerminalReview(result, { ...expected, networkOrigins: undefined }),
  );
});
