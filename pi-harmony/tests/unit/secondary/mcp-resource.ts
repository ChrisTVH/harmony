import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "bun:test";
import { readSecondaryMcpResource } from "../../../src/agents/delegation/mcp-resource-client.ts";

const server = "fixture";
const uri = "docs://manual/start";
const allow = async () => {};
type Mode =
  "missing-server-info" | "oversized-text" | "cancel-ready" | "no-mime";
const methods = ["initialize", "notifications/initialized", "resources/read"];

async function fixture(
  mode: Mode,
  exercise: (
    resource: { server: string; uri: string; port: number },
    calls: string[],
    entered: Promise<void>,
  ) => Promise<void>,
) {
  const calls: string[] = [];
  const entered = Promise.withResolvers<void>();
  const http = createServer(async (request, reply) => {
    const { jsonrpc, id, method } = JSON.parse(
      Buffer.concat(await Array.fromAsync(request)).toString("utf8"),
    );
    calls.push(method);
    if (method === "notifications/initialized") {
      reply.writeHead(202).end();
      return;
    }
    if (method === "resources/read" && mode === "cancel-ready") {
      entered.resolve();
      return;
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { resources: {} },
            ...(mode !== "missing-server-info"
              ? { serverInfo: { name: server, version: "1" } }
              : {}),
          }
        : {
            contents: [
              {
                uri,
                text:
                  mode === "oversized-text"
                    ? "á".repeat(2049)
                    : "text snapshot",
              },
            ],
          };
    reply
      .writeHead(200, { "content-type": "application/json; charset=utf-8" })
      .end(JSON.stringify({ jsonrpc, id, result }));
  });
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    assert.ok(address && typeof address === "object");
    await exercise({ server, uri, port: address.port }, calls, entered.promise);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
}

test("MCP negotiation requires server implementation information before any read", () =>
  fixture("missing-server-info", async (resource, calls) => {
    await assert.rejects(
      readSecondaryMcpResource(resource, new AbortController().signal, allow),
      /protocol/u,
    );
    assert.deepEqual(calls, ["initialize"]);
  }));

test("MCP bounds resource text by UTF-8 bytes", () =>
  fixture("oversized-text", async (resource, calls) => {
    await assert.rejects(
      readSecondaryMcpResource(resource, new AbortController().signal, allow),
      /bounded text/u,
    );
    assert.deepEqual(calls, methods);
  }));

test("MCP accepts a plain UTF-8 text item without a MIME hint", () =>
  fixture("no-mime", async (resource, calls) => {
    assert.equal(
      await readSecondaryMcpResource(
        resource,
        new AbortController().signal,
        allow,
      ),
      "text snapshot",
    );
    assert.deepEqual(calls, methods);
  }));

test("cancelling an active MCP resource read closes it without sending anything else", () =>
  fixture("cancel-ready", async (resource, calls, entered) => {
    const cancel = new AbortController();
    const reading = readSecondaryMcpResource(resource, cancel.signal, allow);
    const refused = assert.rejects(reading, /abort|cancel/u);
    await Promise.race([
      entered,
      reading.then(() => assert.fail("Expected to wait for the read.")),
    ]);
    cancel.abort();
    await refused;
    assert.deepEqual(calls, methods);
  }));
