import { isIP } from "node:net";

export const MAX_NETWORK_ORIGINS = 8;

export function supportsTerminalNetwork(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "terminal_network" in value &&
    value.terminal_network === "scoped-proxy-v1"
  );
}

// The backend also validates origins, resolves names and pins public peers.
// Only canonical ASCII origins are eligible for display and byte-for-byte review.
export function terminalNetworkOrigins(
  system: boolean,
  requiresNetwork: unknown,
  input: unknown,
): string[] | undefined {
  if (
    (system || requiresNetwork !== undefined) &&
    typeof requiresNetwork !== "boolean"
  )
    throw new Error(
      "Set requiresNetwork to true or false for the isolated system toolchain.",
    );
  if (requiresNetwork !== true) {
    if (input !== undefined)
      throw new Error("networkOrigins requires requiresNetwork: true.");
    return;
  }
  if (!system)
    throw new Error(
      "Network operations require the isolated system toolchain.",
    );
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > MAX_NETWORK_ORIGINS
  )
    throw new Error(
      "List 1–8 exact public HTTP or HTTPS origins in networkOrigins.",
    );
  const origins = new Set<string>();
  for (const item of input) {
    const invalid = () =>
      new Error(
        "Each network origin must be a unique public HTTP or HTTPS origin without credentials, path, explicit port, query or fragment.",
      );
    if (
      typeof item !== "string" ||
      item.length > 261 ||
      !/^https?:\/\/[a-z0-9.-]+$/u.test(item)
    )
      throw invalid();
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw invalid();
    }
    const host = url.hostname;
    if (
      url.origin !== item ||
      isIP(host) ||
      host.length > 253 ||
      !host.includes(".") ||
      host
        .split(".")
        .some(
          (part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part),
        ) ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      origins.has(item)
    )
      throw invalid();
    origins.add(item);
  }
  return [...origins].sort();
}
