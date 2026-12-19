import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { restrictedDelivery } from "../../interaction/delivery.ts";
import { request } from "../../transport/request.ts";
import { withScriptScope } from "../authority.ts";
import type { DiscoveryEvidence, FindWorkspace } from "./continuation-task.ts";

const Marker = "harmony_continuation_find";
const Checked = Type.Object(
  { checked: Type.Literal(true) },
  { additionalProperties: false },
);
export const continuationDiscoveryDelivery = restrictedDelivery(
  Marker,
  "[Harmony: workspace discovery output is not retained in Pi history.]",
  (msg) => msg.role === "toolResult" && msg.toolName === "harmony_execute",
  (msg) =>
    !!msg.details && typeof msg.details === "object" && Marker in msg.details,
);

export function registerContinuationDiscoveryDelivery(pi: ExtensionAPI): void {
  pi.on("context", async (event, ctx) => {
    const messages = await continuationDiscoveryDelivery.projectChecked(
      event.messages,
      ctx,
    );
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (continuationDiscoveryDelivery.used(ctx)) return { action: "stop" };
  });
  pi.on("agent_end", (_event, ctx) => {
    continuationDiscoveryDelivery.clear(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    continuationDiscoveryDelivery.clear(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    continuationDiscoveryDelivery.clear(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    continuationDiscoveryDelivery.clear(ctx);
  });
}

export function findWorkspace(
  ctx: Pick<ExtensionContext, "cwd">,
): FindWorkspace | undefined {
  const raw = process.env.HARMONY_READ_ROOT,
    home = process.env.HOME;
  if (!raw || !home || !isAbsolute(raw) || !isAbsolute(home)) return;
  try {
    const path = realpathSync(raw),
      operator = realpathSync(home),
      cwd = realpathSync(ctx.cwd);
    if (
      path === "/" ||
      operator === path ||
      operator.startsWith(path + sep) ||
      (cwd !== path && !cwd.startsWith(path + sep))
    )
      return;
    const identity = statSync(path, { bigint: true });
    const current = statSync(cwd, { bigint: true });
    if (!identity.isDirectory() || !current.isDirectory()) return;
    return {
      path,
      home: operator,
      dev: String(identity.dev),
      ino: String(identity.ino),
      cwd,
      cwd_dev: String(current.dev),
      cwd_ino: String(current.ino),
    };
  } catch {
    return undefined;
  }
}

export async function authorizeContinuationDiscovery(
  ctx: ExtensionContext,
  id: string,
  binding: FindWorkspace,
  evidence: DiscoveryEvidence,
  signal: AbortSignal | undefined,
  check: (
    name: "harmony_find" | "harmony_script_list" | "harmony_grep",
  ) => void,
): Promise<void> {
  const bound = (): void => {
    signal?.throwIfAborted();
    const workspace = findWorkspace(ctx);
    if (!workspace || JSON.stringify(workspace) !== JSON.stringify(binding))
      throw new Error("The discovery root changed.");
  };
  async function authorize(
    name: "harmony_find" | "harmony_script_list" | "harmony_grep",
    operation: string,
    params: object,
  ): Promise<void> {
    const current = (): void => {
      check(name);
      bound();
    };
    current();
    const result = await withScriptScope(ctx.sessionManager, id, () =>
      request(operation, "/", signal, { id, params, discovery: binding }),
    );
    current();
    if (!Value.Check(Checked, result))
      throw new Error("The saved discovery result was not authorized.");
  }
  bound();
  if (evidence.paths.length)
    await authorize("harmony_find", "fs.find_check_delivery", {
      paths: evidence.paths,
    });
  for (const path of evidence.bases)
    await authorize("harmony_find", "fs.list_check_delivery", {
      path,
      names: [],
    });
  for (const page of evidence.pages) {
    await authorize("harmony_script_list", "fs.list_check_delivery", page);
  }
  for (const grep of evidence.greps) {
    await authorize("harmony_grep", "fs.grep_check_delivery", grep);
  }
}
