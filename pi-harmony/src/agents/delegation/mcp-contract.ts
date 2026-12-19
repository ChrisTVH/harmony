import { Type, type Static } from "typebox";

export const SECONDARY_MCP_TOOL = "harmony_read_mcp_resource";
export const SECONDARY_MCP_LIST_TOOL = "harmony_list_mcp_resources";
export const SECONDARY_MCP_LIST_EVIDENCE_TOOL = "harmony_read_mcp_listing";
const ServerId = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$" });
export const SecondaryMcpListParameters = Type.Object(
  { server: ServerId },
  { additionalProperties: false },
);
const Uri = Type.String({ minLength: 1, maxLength: 384 });
export const SecondaryMcpParameters = Type.Object(
  { server: ServerId, uri: Uri },
  { additionalProperties: false },
);
export const McpResource = Type.Object(
  {
    ...SecondaryMcpParameters.properties,
    port: Type.Integer({ minimum: 1024, maximum: 65535 }),
  },
  { additionalProperties: false },
);
export type McpResource = Static<typeof McpResource>;
export type ApprovedMcpInput = Readonly<
  Static<typeof SecondaryMcpParameters> & {
    read(signal: AbortSignal): Promise<string>;
  }
>;

export type ApprovedMcpListing = Readonly<
  Static<typeof SecondaryMcpListParameters> & {
    read(signal: AbortSignal): Promise<string>;
  }
>;

export function exactMcpServer(server: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/u.test(server);
}

export function secondaryMcpResource(
  server: string,
  uri: string,
): string | undefined {
  if (
    !exactMcpServer(server) ||
    !/^docs:\/\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9._-]+)+$/u.test(uri) ||
    uri.length > 384 ||
    uri.split("/").some((part) => part === "." || part === "..")
  )
    return;
  return server + ":" + uri;
}

export function validMcpResources(
  resources: readonly McpResource[] = [],
): boolean {
  const keys = new Set<string>();
  const ports = new Map<string, number>();
  for (const { server, uri, port } of resources) {
    const key = secondaryMcpResource(server, uri);
    if (
      !key ||
      keys.has(key) ||
      (ports.has(server) && ports.get(server) !== port)
    )
      return false;
    keys.add(key);
    ports.set(server, port);
  }
  return true;
}
