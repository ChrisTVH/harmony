// Observe the explicit one-use dispatch flag, forwarding every request to real Rust.
// Test commands print a version string; none contacts an external network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
const backend = process.env.FIXTURE_BACKEND;
const log = process.env.FIXTURE_NETWORK_LOG;
assert.ok(backend && log);
const child = spawn(backend, [], { stdio: ["pipe", "inherit", "inherit"] });
const closed = once(child, "close");
for await (const line of createInterface({ input: process.stdin })) {
  const { operation, params } = JSON.parse(line);
  if (
    operation === "terminal.exec_prepared" &&
    params?.allow_network_once === true
  ) {
    assert.equal(params.require_no_fresh_review, undefined);
    await appendFile(log, "once\n");
  }
  child.stdin.write(line + "\n");
}
child.stdin.end();
const [status] = await closed;
process.exitCode = typeof status === "number" ? status : 1;
