import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Phase } from "../../agents/coordination/coordinator.ts";

/** Operator-only, ephemeral phase metadata. No child/session identifiers, inputs or reports. */
export type DescendantPhase =
  "review" | "running" | "ready" | "done" | "stopped" | "failed";
export interface PyramidActivity {
  name: string;
  phase: Phase;
  descendant?: { name: string; phase: DescendantPhase };
}
interface Sources {
  direct?: (ctx: ExtensionContext) => boolean;
  pyramid?: (ctx: ExtensionContext) => readonly PyramidActivity[];
}
const sources = new WeakMap<ExtensionAPI, Sources>();

export function bindChildAsideActivity<K extends keyof Sources>(
  pi: ExtensionAPI,
  key: K,
  read: NonNullable<Sources[K]>,
): void {
  const entry = sources.get(pi) ?? {};
  entry[key] = read;
  sources.set(pi, entry);
}

export function childAsideActivity(pi: ExtensionAPI, ctx: ExtensionContext) {
  const found = sources.get(pi);
  return {
    running: found?.direct?.(ctx) ?? false,
    pyramid: found?.pyramid?.(ctx) ?? [],
  };
}
