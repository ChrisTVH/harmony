import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { createServer } from "node:http";
import type {
  ExtensionAPI,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import read from "../../../extensions/tools/read.ts";

/** RPC fixture: capture what is sent over HTTP, not the configured tool list. */
const Payload = Type.Object({
  model: Type.String(),
  tools: Type.Optional(
    Type.Array(
      Type.Object({
        function: Type.Optional(Type.Object({ name: Type.String() })),
      }),
    ),
  ),
});

export default async function (pi: ExtensionAPI): Promise<void> {
  const server = createServer(async (request, response) => {
    const payload = checked(
      Payload,
      JSON.parse(
        Buffer.concat(await Array.fromAsync(request)).toString("utf8"),
      ),
    );
    console.log(
      "FIXTURE_TOOLS " +
        JSON.stringify({
          model: payload.model,
          names: (payload.tools ?? []).flatMap((tool) =>
            tool.function ? [tool.function.name] : [],
          ),
        }),
    );
    const chunk = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: payload.model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      chunk({ role: "assistant", content: "fixture" }, null) +
        chunk({}, "stop") +
        "data: [DONE]\n\n",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture port.");
  pi.on("session_shutdown", () => {
    server.close();
    server.closeAllConnections();
  });
  const models: Pick<ProviderModelConfig, "id" | "name" | "input">[] = [
    { id: "plain", name: "Fixture Text", input: ["text"] },
    { id: "vision", name: "Fixture Vision", input: ["text", "image"] },
  ];
  pi.registerProvider("harmony-fixture", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "fixture",
    api: "openai-completions",
    models: models.map((model) => ({
      ...model,
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    })),
  });
  read(pi);
  let checkpoint: string | undefined;
  pi.registerCommand("harmony-checkpoint", {
    description: "Remember the current fixture branch",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      checkpoint = ctx.sessionManager.getLeafId() ?? undefined;
      if (!checkpoint) throw new Error("Missing fixture checkpoint.");
    },
  });
  pi.registerCommand("harmony-return", {
    description: "Navigate to the saved fixture branch",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      if (!checkpoint) throw new Error("Missing fixture checkpoint.");
      await ctx.navigateTree(checkpoint, { summarize: false });
    },
  });
  pi.registerCommand("harmony-disable-view", {
    description: "Manually exclude the visual tool",
    handler: async () => {
      pi.setActiveTools(
        pi.getActiveTools().filter((tool) => tool !== "harmony_view"),
      );
    },
  });
}
