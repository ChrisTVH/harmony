import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import {
  attachmentTransportSupported,
  bindAttachmentTransport,
} from "../attachments/transport.ts";
import { readAuthority } from "../read/delivery.ts";
import { pageScratchText, type ScratchReadRange } from "./query.ts";
import {
  physicalDestination,
  restrictedDelivery,
  sameDestination,
  type Content,
  type Destination,
} from "../interaction/delivery.ts";
import { isScratchReceipt, SCRATCH_MARKER, SCRATCH_RECEIPT } from "./route.ts";
import { renderDiscovery } from "../discovery/search.ts";
import { isScratchInput, ScratchParameters, useScratch } from "./operations.ts";
import {
  isScratchAttachmentPath,
  ScratchStore,
  type ScratchAttachment,
  type RetainedAttachments,
} from "./store.ts";
import {
  safeScratchDiagnostic,
  sanitizeScratchError,
  SCRATCH_TOOL,
  ScratchError,
} from "./errors.ts";

const MAX_AREAS = 8;
interface AttachmentScope {
  recipient: Destination;
  validateWorkspace(): void;
}
interface Area {
  id: string;
  cwd: string;
  store: ScratchStore;
  attachments: Map<string, AttachmentScope>;
}
type RetainedRead = ScratchReadRange & { path: string };
export type ScratchAttachmentView = (
  ctx: ExtensionContext,
  callId: string,
  path: string,
  signal?: AbortSignal,
) => Promise<AgentToolResult<unknown>>;

export type SelectScratch = (
  ctx: ExtensionContext,
  paths: readonly string[],
) => Promise<{
  items: { path: string; text: string }[];
  assertCurrent(): void;
}>;

export type ScratchQuery = (
  ctx: ExtensionContext,
  tool: string,
  id: string,
  signal: AbortSignal | undefined,
  work: (store: ScratchStore, assertCurrent: () => void) => Promise<object>,
) => Promise<{ content: { type: "text"; text: string }[]; details: object }>;

export interface ScratchAccess {
  query: ScratchQuery;
  select: SelectScratch;
  retainAttachments(
    ctx: ExtensionContext,
    entries: readonly ScratchAttachment[],
    assertCurrent: () => void,
  ): Promise<RetainedAttachments>;
  readAttachment(
    ctx: ExtensionContext,
    callId: string,
    input: RetainedRead,
    signal?: AbortSignal,
    limit?: number,
  ): Promise<AgentToolResult<unknown>>;
  viewAttachment: ScratchAttachmentView;
  reserveOutput(
    ctx: ExtensionContext,
    path: string,
  ): Promise<{
    assertCurrent(): void;
    save(text: string, assertTerminal: () => void): Promise<void>;
  }>;
}

export function registerScratch(
  pi: ExtensionAPI,
  backingRoot?: string,
): ScratchAccess {
  type Manager = ExtensionContext["sessionManager"];
  const areas = new Map<Manager, Area>();
  const outbound = new WeakMap<Manager, (ctx: ExtensionContext) => boolean>();
  const transports = new WeakMap<Manager, () => void>();
  const releaseTransport = (owner: Manager) => {
    transports.get(owner)?.();
    transports.delete(owner);
  };
  const areaFor = async (ctx: ExtensionContext): Promise<Area> => {
    const owner = ctx.sessionManager;
    const id = owner.getSessionId();
    const existing = areas.get(owner);
    if (existing && existing.id === id && existing.cwd === ctx.cwd)
      return existing;
    if (!existing && areas.size >= MAX_AREAS) throw new ScratchError("slots");
    const area: Area = {
      id,
      cwd: ctx.cwd,
      store: new ScratchStore(backingRoot),
      attachments: new Map(),
    };
    areas.set(owner, area);
    await existing?.store.close();
    return area;
  };
  const delivery = restrictedDelivery(
    SCRATCH_MARKER,
    SCRATCH_RECEIPT,
    (message) =>
      message.role === "toolResult" &&
      (message.toolName === SCRATCH_TOOL || isScratchReceipt(message)),
    (message) => !safeScratchDiagnostic(message),
  );
  pi.on("tool_result", (event) => sanitizeScratchError(event));
  const clear = async (ctx: ExtensionContext): Promise<void> => {
    const area = areas.get(ctx.sessionManager);
    areas.delete(ctx.sessionManager);
    area?.attachments.clear();
    releaseTransport(ctx.sessionManager);
    outbound.delete(ctx.sessionManager);
    delivery.clear(ctx);
    await area?.store.close();
  };
  pi.on("session_start", (_event, ctx) => clear(ctx));
  pi.on("session_shutdown", (_event, ctx) => clear(ctx));
  pi.on("session_tree", (_event, ctx) => clear(ctx));
  pi.on("model_select", (_event, ctx) => clear(ctx));
  pi.on("agent_end", (_event, ctx) => {
    releaseTransport(ctx.sessionManager);
    delivery.clear(ctx);
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (
      delivery.used(ctx) ||
      ctx.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "toolResult" &&
            (entry.message.toolName === SCRATCH_TOOL ||
              isScratchReceipt(entry.message)),
        )
    )
      return { action: "stop" as const };
  });
  pi.on("before_provider_request", (_event, ctx) => {
    const check = outbound.get(ctx.sessionManager);
    if (!check || check(ctx)) return;
    try {
      ctx.abort();
    } catch {
      /* Reject the payload even if the session is closing. */
    }
    return {};
  });
  pi.on("context", async ({ messages }, ctx) => {
    releaseTransport(ctx.sessionManager);
    outbound.delete(ctx.sessionManager);
    const projected = await delivery.projectChecked(messages, ctx);
    if (projected) return { messages: projected };
  });

  pi.registerTool({
    name: SCRATCH_TOOL,
    label: "Temporary files",
    exposure: "direct",
    executionMode: "sequential",
    description:
      "Write, read, list or remove small temporary text files under the virtual /tmp/harmony/ path. " +
      "No approval is needed. The virtual paths are private to the active Pi session and are not mounted into Terminal. " +
      "Remove unused files when the temporary filesystem runs low on space. Never include secrets: Pi may retain tool arguments in the conversation.",
    parameters: ScratchParameters,
    async execute(callId, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      ctx.signal?.throwIfAborted();
      if (!isScratchInput(params)) throw new ScratchError("invalid");
      const recipient = physicalDestination(ctx.model);
      if (!recipient) throw new ScratchError("destination");
      const owner = ctx.sessionManager;
      const id = owner.getSessionId();
      const area = await areaFor(ctx);
      const { store, cwd } = area;
      const allowed = (current: ExtensionContext): boolean =>
        current.sessionManager === owner &&
        owner.getSessionId() === id &&
        current.cwd === cwd &&
        areas.get(owner) === area &&
        !signal?.aborted &&
        !current.signal?.aborted &&
        sameDestination(current.model, recipient);
      const assertCurrent = (): void => {
        if (!allowed(ctx)) throw new ScratchError("scope");
      };
      const result = await useScratch(store, params, assertCurrent);
      return delivery.stageChecked(
        ctx,
        SCRATCH_TOOL,
        callId,
        recipient,
        [{ type: "text", text: JSON.stringify(result) }],
        async () => assertCurrent(),
        undefined,
        () => {
          const fence = delivery.fence(ctx);
          outbound.set(owner, (destination) => fence() && allowed(destination));
        },
      );
    },
  });

  function bound(
    ctx: ExtensionContext,
    area: Area,
    destination: NonNullable<ReturnType<typeof physicalDestination>>,
  ) {
    const owner = ctx.sessionManager;
    return () => {
      if (
        owner.getSessionId() !== area.id ||
        ctx.cwd !== area.cwd ||
        areas.get(owner) !== area ||
        ctx.signal?.aborted ||
        !sameDestination(ctx.model, destination)
      ) {
        throw new Error("The scratch area for this Terminal request changed.");
      }
    };
  }

  async function retainedResult(
    ctx: ExtensionContext,
    tool: "harmony_read" | "harmony_view",
    callId: string,
    input: RetainedRead,
    signal?: AbortSignal,
    limit = 2000,
  ): Promise<AgentToolResult<unknown>> {
    const owner = ctx.sessionManager;
    const area = areas.get(owner);
    const scope = area?.attachments.get(input.path);
    if (!isScratchAttachmentPath(input.path) || !area || !scope)
      throw new ScratchError("missing");
    const { recipient } = scope;
    if (!attachmentTransportSupported(recipient))
      throw new ScratchError("destination");
    const vision = tool === "harmony_view";
    const allowed = (current: ExtensionContext) => {
      if (
        current.mode !== "tui" ||
        !current.hasUI ||
        current.sessionManager !== owner ||
        current.cwd !== area.cwd ||
        owner.getSessionId() !== area.id ||
        areas.get(owner) !== area ||
        area.attachments.get(input.path) !== scope ||
        !sameDestination(current.model, recipient) ||
        signal?.aborted ||
        current.signal?.aborted ||
        (vision &&
          (!current.model?.input.includes("image") ||
            (pi.getSettings() as { images?: { blockImages?: boolean } }).images
              ?.blockImages))
      ) {
        throw new ScratchError("scope");
      }
      scope.validateWorkspace();
    };
    const initial = delivery.fence(ctx);
    allowed(ctx);
    const captured = await area.store.readAttachment(
      input.path,
      vision ? "image" : "text",
    );
    const assertCurrent = (current: ExtensionContext) => {
      allowed(current);
      captured.assertCurrent();
    };
    assertCurrent(ctx);
    if (!initial()) throw new ScratchError("scope");
    const marker = "Harmony retained attachment transport " + randomUUID();
    const content: Content[] = vision
      ? [
          {
            type: "text",
            text:
              "Retained image at " +
              input.path +
              " (stored quality; the original was not reopened).",
          },
          {
            type: "image",
            mimeType: captured.mimeType,
            data: captured.bytes.toString("base64"),
          },
        ]
      : [
          {
            type: "text",
            text: renderDiscovery(
              pageScratchText(
                input.path,
                captured.bytes.toString("utf8"),
                input,
                limit,
              ),
            ),
          },
        ];
    return delivery.stageChecked(
      ctx,
      tool,
      callId,
      recipient,
      [...content, { type: "text", text: marker }],
      async () => assertCurrent(ctx),
      undefined,
      () => {
        const fence = delivery.fence(ctx);
        const verify = (current: ExtensionContext) => {
          if (!fence()) throw new ScratchError("scope");
          assertCurrent(current);
        };
        const release = bindAttachmentTransport(
          ctx.modelRegistry,
          area.id,
          marker,
          recipient,
          () => verify(ctx),
          { callId, name: tool },
        );
        // Do not return a projected message without its physical gate. The
        // persistent transcript already contains only the standard receipt.
        if (!release) throw new ScratchError("destination");
        transports.set(owner, release);
        outbound.set(owner, (current) => {
          try {
            verify(current);
            return true;
          } catch {
            return false;
          }
        });
      },
    );
  }

  return {
    async retainAttachments(ctx, entries, assertCurrent) {
      const recipient = physicalDestination(ctx.model);
      if (
        ctx.mode !== "tui" ||
        !ctx.hasUI ||
        !recipient ||
        !attachmentTransportSupported(recipient)
      ) {
        throw new ScratchError("destination");
      }
      assertCurrent();
      const area = await areaFor(ctx);
      const current = bound(ctx, area, recipient);
      const scope: AttachmentScope = {
        recipient,
        validateWorkspace: readAuthority(ctx),
      };
      const installed = await area.store.retainAttachments(entries, () => {
        current();
        scope.validateWorkspace();
        assertCurrent();
      });
      try {
        current();
        scope.validateWorkspace();
        assertCurrent();
      } catch (error) {
        await installed.discard();
        throw error;
      }
      for (const path of installed.paths) area.attachments.set(path, scope);
      return {
        paths: installed.paths.slice(),
        assertCurrent: () => {
          current();
          scope.validateWorkspace();
          installed.assertCurrent();
        },
        discard: async () => {
          for (const path of installed.paths) {
            if (area.attachments.get(path) === scope)
              area.attachments.delete(path);
          }
          await installed.discard();
        },
      };
    },
    readAttachment: (ctx, id, input, signal, limit) =>
      retainedResult(ctx, "harmony_read", id, input, signal, limit),
    viewAttachment: (ctx, id, path, signal) =>
      retainedResult(ctx, "harmony_view", id, { path }, signal),
    async query(ctx, tool, callId, signal, work) {
      signal?.throwIfAborted();
      ctx.signal?.throwIfAborted();
      const recipient = physicalDestination(ctx.model);
      if (!recipient) throw new ScratchError("destination");
      const owner = ctx.sessionManager;
      const area = await areaFor(ctx);
      const current = bound(ctx, area, recipient);
      const before = delivery.fence(ctx);
      const check = () => {
        current();
        signal?.throwIfAborted();
      };
      const checkOperation = () => {
        check();
        if (!before()) throw new ScratchError("scope");
      };
      check();
      let result: object;
      try {
        result = await work(area.store, checkOperation);
      } catch (error) {
        if (error instanceof ScratchError) throw error;
        throw new ScratchError("failed");
      }
      check();
      if (!before()) throw new ScratchError("scope");
      return delivery.stageChecked(
        ctx,
        tool,
        callId,
        recipient,
        [{ type: "text", text: renderDiscovery(result) }],
        async () => check(),
        undefined,
        () => {
          const fence = delivery.fence(ctx);
          outbound.set(
            owner,
            (destination) =>
              fence() &&
              destination.sessionManager === owner &&
              destination.cwd === area.cwd &&
              !destination.signal?.aborted &&
              sameDestination(destination.model, recipient) &&
              areas.get(owner) === area &&
              owner.getSessionId() === area.id &&
              !signal?.aborted,
          );
        },
      );
    },
    async select(ctx, paths) {
      const area = areas.get(ctx.sessionManager);
      const destination = physicalDestination(ctx.model);
      if (!area || !destination)
        throw new Error("No current scratch area for this Terminal request.");
      const current = bound(ctx, area, destination);
      current();
      const captured = await area.store.snapshot(paths);
      current();
      return {
        items: captured.items,
        assertCurrent: () => {
          current();
          captured.assertCurrent();
        },
      };
    },
    async reserveOutput(ctx, path) {
      const destination = physicalDestination(ctx.model);
      if (!destination) throw new ScratchError("destination");
      const area = await areaFor(ctx);
      const current = bound(ctx, area, destination);
      const assertCurrent = () => {
        current();
        area.store.assertAvailable(path);
      };
      assertCurrent();
      // Check the backing store before running the command, not only after capture.
      const capacity = await area.store.capacity();
      if (capacity.availableBytes === 0) throw new ScratchError("full");
      assertCurrent();
      return {
        assertCurrent,
        save: (text, assertTerminal) =>
          area.store.write(path, text, () => {
            assertTerminal();
            assertCurrent();
          }),
      };
    },
  };
}
