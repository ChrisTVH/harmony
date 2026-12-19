// Benign local MCP fixture. No files, network calls or credentials.
import { createInterface } from "node:readline";

const tool = {
  name: "echo",
  description: "Return a fixed fixture marker.",
  inputSchema: { type: "object", properties: {} },
};
for await (const line of createInterface({ input: process.stdin })) {
  const call = JSON.parse(line);
  if (call.id === undefined) continue;
  let result: object;
  switch (call.method) {
    case "initialize":
      result = {
        protocolVersion: call.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "Harmony loopback fixture", version: "1.0.0" },
      };
      break;
    case "tools/list":
      result = { tools: [tool, { ...tool, name: "blocked" }] };
      break;
    case "tools/call":
      result = {
        content: [
          {
            type: "text",
            text:
              call.params.name === "echo"
                ? "fixture-mcp-executed"
                : "fixture-blocked-tool-executed",
          },
        ],
      };
      break;
    default:
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: call.id,
          error: { code: -32601, message: "Method not found" },
        }) + "\n",
      );
      continue;
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: call.id, result }) + "\n",
  );
}
