import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import type { ReviewRead } from "./job.ts";
import {
  secondaryMcpResource,
  type ApprovedMcpInput,
  type McpResource,
} from "./mcp-contract.ts";
import { readSecondaryMcpResource } from "./mcp-resource-client.ts";

type Check = (resource: string, signal: AbortSignal) => Promise<void>;

export function scopedSecondaryMcp(
  resources: readonly McpResource[],
  keepCodeInput = false,
) {
  const allowed = new Map(
    resources.map((resource) => [
      secondaryMcpResource(resource.server, resource.uri)!,
      Object.freeze({ ...resource }),
    ]),
  );
  let attempted = false;
  let dispatched: string | undefined;
  let shared: { key: string; text: string } | undefined;
  return {
    hasDispatch: () => dispatched !== undefined,
    approvedForCode(): ApprovedMcpInput | undefined {
      const key = shared?.key;
      const resource = key && allowed.get(key);
      if (!key || !resource) return;
      const { server, uri } = resource;
      return Object.freeze({
        server,
        uri,
        async read(signal: AbortSignal) {
          signal.throwIfAborted();
          if (shared?.key !== key)
            throw new Error("The approved MCP snapshot was discarded.");
          return shared.text;
        },
      });
    },
    discardCodeInput() {
      keepCodeInput = false;
      shared = undefined;
    },
    hasDispatchFor: (key: string) => dispatched === key,
    async verify(signal: AbortSignal, check: Check) {
      if (dispatched !== undefined) await check(dispatched, signal);
      signal.throwIfAborted();
    },
    async read(
      ctx: ExtensionContext,
      recipient: string,
      server: string,
      uri: string,
      signal: AbortSignal,
      check: Check,
      pause: ReviewRead,
    ): Promise<object> {
      const key = secondaryMcpResource(server, uri);
      const resource = key && allowed.get(key);
      if (!key || !resource) return { status: "mcp_resource_not_assigned" };
      if (attempted) return { status: "mcp_resource_already_requested" };
      const current = async (active: AbortSignal) => {
        active.throwIfAborted();
        await check(key, active);
        active.throwIfAborted();
      };
      await current(signal);
      if (attempted) return { status: "mcp_resource_already_requested" };
      attempted = true;
      const destination =
        "Local MCP: " +
        quotedField("http://127.0.0.1:" + resource.port + "/mcp") +
        "\nResource: " +
        quotedField(key) +
        "\nRecipient: " +
        quotedField(recipient);
      const approved = await pause((operator) =>
        reviewChoice(
          ctx,
          "Read this exact local MCP resource?",
          destination,
          "Read this MCP resource",
          operator,
          current,
        ),
      );
      await current(signal);
      if (approved !== "once") return { status: "mcp_resource_not_approved" };
      let text: string;
      try {
        text = await readSecondaryMcpResource(
          resource,
          signal,
          async (active) => {
            await current(active);
            dispatched = key;
          },
        );
      } catch {
        await current(signal);
        return { status: "mcp_resource_unavailable" };
      }
      await current(signal);
      const share = await pause((operator) =>
        reviewChoice(
          ctx,
          "Share this exact MCP text with the secondary?",
          [destination, "Exact text (JSON-escaped): " + quotedField(text)].join(
            "\n",
          ),
          "Share this exact MCP text",
          operator,
          current,
        ),
      );
      await current(signal);
      if (share !== "once") return { status: "mcp_text_not_approved" };
      if (keepCodeInput) shared = { key, text };
      return { kind: "untrusted_mcp_resource", server, uri, text };
    },
  };
}
