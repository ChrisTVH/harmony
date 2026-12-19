import type {
  ExtensionAPI,
  ExtensionContext,
  SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import {
  bindAsideSource,
  observeAsideVisibility,
} from "../tui/aside/sources.ts";
import { SKILL_TOOL } from "./contract.ts";

const MAX_RECORDED = 128;
const SHOWN = 4;
type Use = {
  session: string;
  cwd: string;
  names: Set<string>;
  overflow: boolean;
};
const uses = new WeakMap<ExtensionAPI, WeakMap<object, Use>>();

export function nativeAsideSkills(
  commands: readonly SlashCommandInfo[],
): string[] {
  const names = new Set<string>();
  for (const entry of commands) {
    if (entry.source !== "skill" || !entry.name.startsWith("skill:")) continue;
    const value = entry.name.slice(6);
    if (value && value.length <= 128 && !/[\s\p{C}]/u.test(value))
      names.add(value);
  }
  return [...names].sort();
}

/** Record the name only when the existing authorized delivery occurs. */
export function noteAsideSkillUse(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
): void {
  const store = uses.get(pi);
  if (!store || !ctx.hasUI || ctx.mode !== "tui") return;
  const owner = ctx.sessionManager;
  const session = owner.getSessionId();
  let record = store.get(owner);
  if (!record || record.session !== session || record.cwd !== ctx.cwd) {
    record = { session, cwd: ctx.cwd, names: new Set(), overflow: false };
    store.set(owner, record);
  }
  if (record.names.size < MAX_RECORDED) record.names.add(name);
  else if (!record.names.has(name)) record.overflow = true;
}

export function bindSkillsAside(pi: ExtensionAPI): void {
  const store = new WeakMap<object, Use>();
  uses.set(pi, store);
  let native:
    | { owner: object; session: string; cwd: string; names: string[] }
    | undefined;
  const clear = () => {
    native = undefined;
  };
  observeAsideVisibility(pi, (ctx, visible) => {
    clear();
    if (!visible || ctx.mode !== "tui" || !ctx.hasUI) return;
    // This is Pi's already-loaded and trusted command catalog, not a disk scan.
    native = {
      owner: ctx.sessionManager,
      session: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      names: nativeAsideSkills(pi.getCommands()),
    };
  });
  pi.on("session_start", clear);
  pi.on("session_shutdown", (_event, ctx) => {
    clear();
    store.delete(ctx.sessionManager);
  });
  const clearUses = (_event: unknown, ctx: ExtensionContext) => {
    store.delete(ctx.sessionManager);
  };
  pi.on("session_tree", clearUses);
  pi.on("model_select", clearUses);
  bindAsideSource(pi, "Skills", (ctx) => {
    const owner = ctx.sessionManager;
    const session = owner.getSessionId();
    if (
      native?.owner !== owner ||
      native.session !== session ||
      native.cwd !== ctx.cwd
    )
      return [];
    const rows: string[] = [];
    if (native.names.length) rows.push(native.names.length + " loaded by Pi");
    const used = store.get(owner);
    if (
      used?.session === session &&
      used.cwd === ctx.cwd &&
      used.names.size &&
      pi.getActiveTools().includes(SKILL_TOOL)
    ) {
      rows.push(used.names.size + (used.overflow ? "+" : "") + " Harmony used");
    }
    rows.push(...native.names.slice(0, SHOWN));
    if (native.names.length > SHOWN)
      rows.push("+" + (native.names.length - SHOWN) + " more in /skills");
    return rows;
  });
}
