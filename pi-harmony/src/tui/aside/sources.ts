import { splitAsideBranch } from "./tree-prefix.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const labels = [
  "Knowledge",
  "Memory",
  "Goals",
  "MCP",
  "Secrets",
  "Skills",
  "Secondary sessions",
  "Background work",
  "Code Mode",
] as const;
export type AsideLabel = (typeof labels)[number];
export interface AsideSection {
  label: string;
  rows: readonly string[];
}
export type AsideSnapshot = readonly AsideSection[];

type Read = (ctx: ExtensionContext) => readonly string[];
const sources = new WeakMap<ExtensionAPI, Map<AsideLabel, Read>>();

/** Feature owners register display-only summaries; no selector may perform I/O or expose stored content. */
export function bindAsideSource(
  pi: ExtensionAPI,
  label: AsideLabel,
  read: Read,
): void {
  const registered = sources.get(pi) ?? new Map();
  registered.set(label, read);
  sources.set(pi, registered);
}

export function asideLine(value: string): string {
  return [
    ...value
      .slice(0, 384)
      .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  ]
    .slice(0, 128)
    .join("");
}

export function readAsideSources(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): AsideSnapshot {
  if (ctx.mode !== "tui" || !ctx.hasUI) return [];
  const registered = sources.get(pi);
  if (!registered) return [];
  const result: AsideSection[] = [];
  for (const label of labels) {
    const read = registered.get(label);
    if (!read) continue;
    try {
      const rows = read(ctx)
        .slice(0, 8)
        .map((value) => {
          const branch =
            label === "Secondary sessions"
              ? splitAsideBranch(value)
              : undefined;
          if (!branch) return asideLine(value);
          const text = asideLine(branch.label);
          return text ? branch.prefix + text : "";
        })
        .filter(Boolean);
      if (rows.length) result.push({ label, rows });
    } catch {
      /* Optional presentation never interrupts Pi. */
    }
  }
  return result;
}

type VisibilityObserver = (ctx: ExtensionContext, eligible: boolean) => void;
const visibility = new WeakMap<
  ExtensionAPI,
  {
    listeners: VisibilityObserver[];
    current?: {
      owner: ExtensionContext["sessionManager"];
      session: string;
      cwd: string;
      eligible: boolean;
    };
  }
>();

export function observeAsideVisibility(
  pi: ExtensionAPI,
  callback: VisibilityObserver,
): void {
  const entry = visibility.get(pi) ?? { listeners: [] };
  entry.listeners.push(callback);
  visibility.set(pi, entry);
}

/** May be called while computing native layout. Observers must only enqueue, never read storage here. */
export function setAsideVisible(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  eligible: boolean,
): void {
  const entry = visibility.get(pi);
  if (!entry) return;
  const current = {
    owner: ctx.sessionManager,
    session: ctx.sessionManager.getSessionId(),
    cwd: ctx.cwd,
    eligible,
  };
  const prior = entry.current;
  if (
    prior?.owner === current.owner &&
    prior.session === current.session &&
    prior.cwd === current.cwd &&
    prior.eligible === eligible
  )
    return;
  entry.current = current;
  for (const listener of entry.listeners) {
    try {
      listener(ctx, eligible);
    } catch {
      /* Optional view events do not interrupt layout. */
    }
  }
}
