import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseListing, type ListRequest } from "../../discovery/schema.ts";
import {
  HarmonyError,
  request,
  type DiscoveryScope,
} from "../../transport/request.ts";
import type { SecondaryLimits } from "./authority.ts";
import type { DelegationWorkspace } from "./workspace.ts";

interface PageReceipt {
  path: string;
  names: string[];
}
const Checked = Type.Object(
  { checked: Type.Literal(true) },
  { additionalProperties: false },
);
const MAX_ENTRIES = 16;

export function scopedSecondaryListing(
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
    secondary_list: { agent, limits, directories },
  };
  const receipts: PageReceipt[] = [];
  const allowed = new Set(directories);
  async function check(
    receipt: PageReceipt,
    signal: AbortSignal,
  ): Promise<void> {
    const result = await request(
      "fs.list_check_delivery",
      workspace.cwd,
      signal,
      { params: receipt, discovery },
    );
    if (!Value.Check(Checked, result))
      throw new Error("Secondary directory page could not be reauthorized.");
  }
  return {
    async verify(signal: AbortSignal): Promise<void> {
      for (const receipt of receipts) await check(receipt, signal);
    },
    async list(args: ListRequest, signal: AbortSignal): Promise<object> {
      const path = args.path ?? ".";
      const limit = args.limit ?? MAX_ENTRIES;
      if (!allowed.has(path) || limit > MAX_ENTRIES)
        return { status: "not_permitted" };
      const params = { ...args, path, limit };
      let raw: unknown;
      try {
        raw = await request("fs.list", workspace.cwd, signal, {
          params,
          discovery,
        });
      } catch (error) {
        signal.throwIfAborted();
        // Don't echo backend details about protected directories or scan limits.
        if (error instanceof HarmonyError) return { status: "not_available" };
        throw error;
      }
      const { entries, next_after, skipped_non_utf8 } = parseListing(
        raw,
        params,
      );
      if (skipped_non_utf8 !== 0)
        throw new Error("Backend did not enforce the secondary listing scope.");
      const receipt = { path, names: entries.map((entry) => entry.name) };
      await check(receipt, signal);
      receipts.push(receipt);
      return { path, entries, next_after };
    },
  };
}
