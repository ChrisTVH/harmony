import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import type { ReviewRead } from "./job.ts";
import { listSecondaryMcpResources } from "./mcp-resource-client.ts";
import type { ApprovedMcpListing, McpResource } from "./mcp-contract.ts";

type Check = (
  server: string,
  resources: readonly McpResource[],
  signal: AbortSignal,
) => Promise<void>;

export function scopedSecondaryMcpListing(
  resources: readonly McpResource[],
  keepCodeInput = false,
) {
  const allowed = new Map<string, McpResource[]>();
  for (const entry of resources) {
    const scope = allowed.get(entry.server);
    const resource = Object.freeze({ ...entry });
    if (scope) scope.push(resource);
    else allowed.set(entry.server, [resource]);
  }
  let attempted = false;
  let dispatched: string | undefined;
  let codeInput: string | undefined;
  return {
    approvedForCode(): ApprovedMcpListing | undefined {
      const server = dispatched;
      if (server === undefined || codeInput === undefined) return;
      return Object.freeze({
        server,
        async read(signal: AbortSignal) {
          signal.throwIfAborted();
          if (codeInput === undefined)
            throw new Error("The approved MCP listing was discarded.");
          return codeInput;
        },
      });
    },
    discardCodeInput() {
      keepCodeInput = false;
      codeInput = undefined;
    },
    hasDispatch: () => dispatched !== undefined,
    hasDispatchFor: (server: string) => dispatched === server,
    async verify(signal: AbortSignal, check: Check) {
      if (dispatched !== undefined)
        await check(dispatched, allowed.get(dispatched)!, signal);
      signal.throwIfAborted();
    },
    async list(
      ctx: ExtensionContext,
      recipient: string,
      server: string,
      signal: AbortSignal,
      check: Check,
      pause: ReviewRead,
    ): Promise<object> {
      const scope = allowed.get(server);
      const first = scope?.[0];
      if (!scope || !first) return { status: "mcp_server_not_assigned" };
      if (attempted) return { status: "mcp_listing_already_requested" };
      const current = async (active: AbortSignal) => {
        active.throwIfAborted();
        await check(server, scope, active);
        active.throwIfAborted();
      };
      await current(signal);
      if (attempted) return { status: "mcp_listing_already_requested" };
      attempted = true;
      const uris = scope.map((resource) => resource.uri);
      const approved = await pause((operator) =>
        reviewChoice(
          ctx,
          "List this exact local MCP server?",
          [
            "Server: " + quotedField(server),
            "Local MCP: " +
              quotedField("http://127.0.0.1:" + first.port + "/mcp"),
            "Recipient: " + quotedField(recipient),
            "Share only matches from this exact URI list, not document bodies or server metadata:",
            ...uris.map(quotedField),
          ].join("\n"),
          "List assigned MCP resources",
          operator,
          current,
        ),
      );
      await current(signal);
      if (approved !== "once") return { status: "mcp_listing_not_approved" };
      let matches: string[];
      try {
        matches = await listSecondaryMcpResources(
          server,
          first.port,
          uris,
          signal,
          async (active) => {
            await current(active);
            dispatched = server;
          },
        );
      } catch {
        await current(signal);
        return { status: "mcp_listing_unavailable" };
      }
      await current(signal);
      const receipt = {
        kind: "untrusted_mcp_resource_listing",
        server,
        uris: matches,
        scope: "first_page_only",
      };
      if (keepCodeInput) codeInput = JSON.stringify(receipt);
      return receipt;
    },
  };
}
