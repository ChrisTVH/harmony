import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { renderDiscovery } from "../../discovery/search.ts";
import { parseSearch } from "../../discovery/schema.ts";
import {
  HarmonyError,
  request,
  type DiscoveryScope,
} from "../../transport/request.ts";
import type { SecondaryLimits } from "./authority.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const closed = { additionalProperties: false } as const;
const Path = Type.String({ minLength: 1, maxLength: 512 });
const Pattern = Type.String({ minLength: 1, maxLength: 1024 });
export const FindParameters = Type.Object(
  {
    path: Path,
    pattern: Pattern,
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
  },
  closed,
);
export const GrepParameters = Type.Object(
  {
    path: Path,
    pattern: Pattern,
    include: Type.Optional(Pattern),
    literal: Type.Optional(Type.Boolean()),
    ignore_case: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
  },
  closed,
);
export type FindRequest = Static<typeof FindParameters>;
export type GrepRequest = Static<typeof GrepParameters>;

const Checked = Type.Object({ checked: Type.Literal(true) }, closed);
const Source = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    revision: Type.String({ minLength: 1, maxLength: 192 }),
  },
  closed,
);
const Capture = Type.Object(
  {
    base: Path,
    sources: Type.Array(Source, { maxItems: 8 }),
    result: Type.Unknown(),
  },
  closed,
);
type Receipt =
  | {
      operation: "fs.find_check_delivery";
      params: { base: string; paths: string[] };
    }
  | {
      operation: "fs.grep_check_delivery";
      params: { base: string; sources: Static<typeof Source>[] };
    };

const MAX_SEARCH_RESPONSE_BYTES = 4096;

function boundedResult<T>(
  items: T[],
  format: (kept: T[], truncated: boolean) => object,
): { kept: T[]; output: object } {
  const kept = items.slice();
  for (;;) {
    const output = format(kept, kept.length < items.length);
    if (Buffer.byteLength(renderDiscovery(output)) <= MAX_SEARCH_RESPONSE_BYTES)
      return { kept, output };
    if (!kept.length)
      throw new Error("Could not fit the secondary search response.");
    kept.pop();
  }
}

export function scopedSecondarySearch(
  workspace: DelegationWorkspace,
  home: string,
  agent: string,
  directories: readonly string[],
  limits: SecondaryLimits,
) {
  const discovery: DiscoveryScope = {
    path: workspace.root,
    home,
    cwd: workspace.cwd,
    dev: workspace.root_identity[0],
    ino: workspace.root_identity[1],
    cwd_dev: workspace.cwd_identity[0],
    cwd_ino: workspace.cwd_identity[1],
    secondary_list: { agent, limits, directories, recursive: true },
  };
  const allowed = new Set(directories);
  const receipts: Receipt[] = [];
  let calls = 0;
  async function check(receipt: Receipt, signal: AbortSignal) {
    const result = await request(receipt.operation, workspace.cwd, signal, {
      params: receipt.params,
      discovery,
    });
    if (!Value.Check(Checked, result))
      throw new Error("Secondary search results could not be reauthorized.");
  }
  async function search(
    kind: "find" | "grep",
    args: FindRequest | GrepRequest,
    signal: AbortSignal,
  ): Promise<object> {
    if (!allowed.has(args.path)) return { status: "not_permitted" };
    if (calls++ >= 4) return { status: "limit_exceeded" };
    const params = { ...args, limit: args.limit ?? (kind === "find" ? 16 : 8) };
    try {
      if (kind === "find") {
        const result = parseSearch(
          "fs.find",
          await request("fs.find", workspace.cwd, signal, {
            params,
            discovery,
          }),
          params,
        );
        if (!("paths" in result))
          throw new Error("Secondary find did not return paths.");
        const { kept, output } = boundedResult(result.paths, (paths, cut) => ({
          ...result,
          paths,
          ...(cut
            ? { truncated: true, truncation_reason: "response_bytes" }
            : {}),
        }));
        const receipt: Receipt = {
          operation: "fs.find_check_delivery",
          params: { base: args.path, paths: kept },
        };
        await check(receipt, signal);
        receipts.push(receipt);
        return output;
      }
      const raw = await request("fs.grep_capture", workspace.cwd, signal, {
        params,
        discovery,
      });
      if (!Value.Check(Capture, raw) || raw.base !== args.path)
        throw new Error("Unexpected secondary grep capture.");
      const result = parseSearch("fs.grep", raw.result, params);
      if (!("matches" in result))
        throw new Error("Secondary grep did not return matches.");
      const expected = new Set(result.matches.map((match) => match.path));
      if (
        raw.sources.length !== expected.size ||
        !raw.sources.every((source) => expected.delete(source.path))
      ) {
        throw new Error("Secondary grep proof does not match its sources.");
      }
      const { kept, output } = boundedResult(
        result.matches,
        (matches, cut) => ({
          matches,
          truncated: cut || result.truncated,
          truncation_reason: cut ? "response_bytes" : result.truncation_reason,
        }),
      );
      const paths = new Set(kept.map((match) => match.path));
      const sources = raw.sources.filter((source) => paths.has(source.path));
      const receipt: Receipt = {
        operation: "fs.grep_check_delivery",
        params: { base: raw.base, sources },
      };
      await check(receipt, signal);
      receipts.push(receipt);
      return output;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HarmonyError) return { status: "not_available" };
      throw error;
    }
  }
  return {
    async verify(signal: AbortSignal) {
      for (const receipt of receipts) await check(receipt, signal);
    },
    find: (args: FindRequest, signal: AbortSignal) =>
      search("find", args, signal),
    grep: (args: GrepRequest, signal: AbortSignal) =>
      search("grep", args, signal),
  };
}
