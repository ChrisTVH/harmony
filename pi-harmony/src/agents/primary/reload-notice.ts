import { createHash } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { harnessPreferences } from "../../preferences/operator.ts";

const ENTRY = "harmony-instructions-reloaded";
const Layer = Type.Union([
  Type.Literal("global guidance"),
  Type.Literal("primary behavior"),
  Type.Literal("primary agent"),
  Type.Literal("skill"),
]);
const Notice = Type.Object(
  {
    layers: Type.Array(Layer, { minItems: 1, maxItems: 4, uniqueItems: true }),
  },
  { additionalProperties: false },
);

export type ReloadLayer = Static<typeof Layer>;

export function registerReloadNotice(pi: ExtensionAPI): void {
  pi.registerEntryRenderer(ENTRY, ({ data }, _options, theme) => {
    if (!Value.Check(Notice, data)) return;
    const text =
      "Harmony reloaded instructions: " + data.layers.join(", ") + ".";
    return {
      render(width) {
        const lines: string[] = [];
        if (width > 0)
          for (let offset = 0; offset < text.length; offset += width) {
            lines.push(theme.fg("muted", text.slice(offset, offset + width)));
          }
        return lines;
      },
      invalidate() {},
    };
  });
}

export function instructionReloads(
  pi: ExtensionAPI,
): (
  ctx: ExtensionContext,
  revisions: ReadonlyMap<ReloadLayer, string>,
) => void {
  const observed = new WeakMap<
    object,
    { session: string; revisions: ReadonlyMap<ReloadLayer, string> }
  >();
  return (ctx, revisions) => {
    const manager = ctx.sessionManager;
    const session = manager.getSessionId();
    const previous = observed.get(manager);
    observed.set(manager, { session, revisions });
    if (previous?.session !== session) return;
    const changed = Array.from(
      new Set([...previous.revisions.keys(), ...revisions.keys()]),
    ).filter((layer) => previous.revisions.get(layer) !== revisions.get(layer));
    if (changed.length && harnessPreferences(ctx).announce_instruction_reload)
      pi.appendEntry(ENTRY, { layers: changed });
  };
}

export function skillReloads(
  pi: ExtensionAPI,
): (ctx: ExtensionContext, id: string, text: string) => void {
  const observed = new WeakMap<
    object,
    { session: string; skills: Map<string, string> }
  >();
  return (ctx, id, text) => {
    const manager = ctx.sessionManager;
    const session = manager.getSessionId();
    let state = observed.get(manager);
    if (state?.session !== session) {
      state = { session, skills: new Map() };
      observed.set(manager, state);
    }
    const revision = createHash("sha256").update(text).digest("hex");
    const previous = state.skills.get(id);
    state.skills.delete(id);
    if (state.skills.size >= 32) {
      const oldest = state.skills.keys().next().value;
      if (oldest !== undefined) state.skills.delete(oldest);
    }
    state.skills.set(id, revision);
    if (
      previous !== undefined &&
      previous !== revision &&
      harnessPreferences(ctx).announce_instruction_reload
    )
      pi.appendEntry(ENTRY, { layers: ["skill"] });
  };
}
