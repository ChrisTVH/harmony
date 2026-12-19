import { isScratchReadCall } from "../scratch/route.ts";

export const TERMINAL_STATUS_TOOL = "harmony_terminal_status";
const queryNames = new Set([
  "harmony_read",
  "harmony_ls",
  "harmony_find",
  "harmony_grep",
  "harmony_check_patch_syntax",
  TERMINAL_STATUS_TOOL,
]);

interface QueryCall {
  id: string;
  name: string;
  arguments: unknown;
}

export const GROUP_READ_RETRY =
  "This file needs operator approval. Retry harmony_read alone to request it.";
export const GROUP_LIST_RETRY =
  "This directory page needs operator approval. Retry harmony_ls alone to request it.";

/** A group may use ordinary backend calls, never a review or standing grant. */
export function workspaceQueryGroup() {
  let ids = new Set<string>();
  return {
    capture(calls: readonly QueryCall[]): boolean {
      // Terminal delivery holds one private result per session, so a
      // second status in the same turn would discard the first receipt.
      const eligible =
        calls.length > 1 &&
        calls.filter((call) => call.name === TERMINAL_STATUS_TOOL).length <=
          1 &&
        calls.every(
          (call) =>
            queryNames.has(call.name) &&
            !isScratchReadCall(call.name, call.arguments),
        );
      ids = new Set(eligible ? calls.map((call) => call.id) : []);
      return eligible;
    },
    has: (id: string) => ids.has(id),
    clear: () => ids.clear(),
  };
}

export type WorkspaceQueryGroup = ReturnType<typeof workspaceQueryGroup>;
