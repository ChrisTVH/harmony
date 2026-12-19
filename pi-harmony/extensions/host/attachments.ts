import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  attachmentCandidate,
  attachmentCandidates,
  pastedAttachmentPath,
  usableAttachmentPath,
} from "../../src/attachments/candidates.ts";
import {
  attachmentName,
  bindDraft,
  draftKey,
  inlineAttachmentSize,
  MAX_ATTACHMENT_PAYLOAD,
  MAX_CLIPBOARD_BYTES,
  MAX_DRAFT_ATTACHMENTS,
  userPromptText,
  type DraftAttachment,
} from "../../src/attachments/draft.ts";
import { materializeAttachment } from "../../src/attachments/materialize.ts";
import { temporaryAttachment } from "../../src/attachments/temporary.ts";
import { stageAttachmentTitle } from "../../src/attachments/title-proof.ts";
import type { ScratchAccess } from "../../src/scratch/runtime.ts";
import {
  attachmentTransportSupported,
  bindAttachmentTransport,
} from "../../src/attachments/transport.ts";
import {
  physicalDestination,
  recipientLabel,
  sameDestination,
  type Content,
} from "../../src/interaction/delivery.ts";
import { quotedField } from "../../src/interaction/quote.ts";
import { directReview } from "../../src/interaction/review.ts";
import {
  launchProfile,
  primaryScope,
} from "../../src/permissions/primary-context.ts";
import { relativeWorkspacePath } from "../../src/permissions/workspace-path.ts";
import { readAuthority } from "../../src/read/delivery.ts";
import {
  attachmentAutocomplete,
  attachmentChip,
  stripImageChipIdentity,
  type AttachmentSelection,
} from "../../src/tui/editor/attachments.ts";
import { promptHighlighter } from "../../src/tui/editor/prompt-markdown.ts";
import { formatUserPrompt } from "../../src/tui/renderers/user-prompt.ts";
import {
  bindAttachmentClipboard,
  type ClipboardHost,
} from "../../src/tui/host/attachment-clipboard.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import {
  addAutocomplete,
  notifyOperator,
} from "../../src/tui/host/operator.ts";
import {
  centerWelcomeLine,
  welcomeGeometry,
} from "../../src/tui/components/welcome.ts";

type Manager = ExtensionContext["sessionManager"];
type Loaded = { name: string; content: Content[]; validate(): Promise<void> };
type Retained = Awaited<ReturnType<ScratchAccess["retainAttachments"]>>;
type Pending = {
  manager: Manager;
  session: string;
  leaf: string | null;
  projectedLeaf?: string;
  text: string;
  destination: NonNullable<ReturnType<typeof physicalDestination>>;
  check(ctx: ExtensionContext): void;
  controller: AbortController;
  loaded: Loaded[];
  retained: Retained;
  armed: boolean;
  expires?: ReturnType<typeof setTimeout>;
};

const NOTICE = "No attachments were sent.";
const IMAGE_UNAVAILABLE =
  "The selected model cannot receive images, or Pi has blocked images.";
const SETTING_WIDGET = "harmony.attachments";
const reviewClipboard = directReview(
  "Clipboard attachment cancelled. No image was sent.",
);

type Settings = { images?: { blockImages?: boolean; autoResize?: boolean } };
function canSendImages(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
  return Boolean(
    ctx.model?.input.includes("image") &&
    !(pi.getSettings() as Settings).images?.blockImages,
  );
}

function activeMedia(selection: AttachmentSelection): boolean {
  return (
    selection.media === "image" ||
    (selection.media === "pdf" && selection.pdfView === "image")
  );
}

export function registerHarmonyAttachments(
  pi: ExtensionAPI,
  welcomeVisible: () => boolean = () => false,
  scratch?: Pick<ScratchAccess, "retainAttachments">,
): Promise<void> {
  if (!hasHarmonyLauncherPresentation() || process.env.HARMONY_MCP_ONLY === "1")
    return Promise.resolve();
  pi.registerMarkdownTransformer(formatUserPrompt, { messageTypes: ["user"] });
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const authority = primaryScope(pi, launchProfile(rules), rules);
  const draft = new Map<string, DraftAttachment>();
  const used = new WeakSet<Manager>();
  const invalidated = new WeakMap<Manager, Set<string>>();
  let pending: Pending | undefined;
  let transport: { controller: AbortController; release(): void } | undefined;
  let active:
    | {
        ctx: ExtensionContext;
        id: string;
        unsubscribe?: () => void;
        unstyle?: () => void;
      }
    | undefined;
  let clipboard: ClipboardHost | undefined;
  let selected: AbortController | undefined;
  const args = process.argv.slice(2);
  const mode = args.indexOf("--mode");
  const headless =
    args.includes("--print") ||
    args.includes("-p") ||
    (mode >= 0 && args[mode + 1] !== "tui") ||
    args.some((arg) => arg.startsWith("--mode=") && arg !== "--mode=tui");
  const ready = headless
    ? Promise.resolve()
    : bindAttachmentClipboard().then((host) => {
        clipboard = host;
      });
  const current = (ctx: ExtensionContext) =>
    active?.ctx.sessionManager === ctx.sessionManager &&
    active.id === ctx.sessionManager.getSessionId() &&
    active.ctx.cwd === ctx.cwd &&
    ctx.mode === "tui" &&
    ctx.hasUI;
  const stop = () => {
    selected?.abort();
    selected = undefined;
    transport?.controller.abort();
    transport?.release();
    transport = undefined;
    clearTimeout(pending?.expires);
    if (pending) {
      void pending.retained.discard().catch(() => {});
      let receipts = invalidated.get(pending.manager);
      if (!receipts) invalidated.set(pending.manager, (receipts = new Set()));
      receipts.add(pending.text);
      if (receipts.size > MAX_DRAFT_ATTACHMENTS)
        receipts.delete(receipts.values().next().value!);
      pending.controller.abort();
    }
    pending = undefined;
  };
  const clear = (ctx: ExtensionContext) => {
    stop();
    draft.clear();
    clipboard?.captures.delete(ctx.sessionManager);
    ctx.ui.setWidget(SETTING_WIDGET, undefined);
    active?.unsubscribe?.();
    active?.unstyle?.();
    active = undefined;
  };

  function stage(
    ctx: ExtensionContext,
    selection: AttachmentSelection,
    image?: DraftAttachment["clipboard"],
    preserve: readonly string[] = [],
  ): string | undefined {
    if (!current(ctx) || !usableAttachmentPath(selection.path)) return;
    const raw = ctx.ui.getEditorText();
    for (const key of draft.keys())
      if (!raw.includes(key) && !preserve.includes(key)) draft.delete(key);
    if (
      draft.size >= MAX_DRAFT_ATTACHMENTS ||
      (image &&
        [...draft.values()].reduce(
          (sum, item) => sum + (item.clipboard?.bytes.byteLength ?? 0),
          image.bytes.byteLength,
        ) > MAX_CLIPBOARD_BYTES)
    ) {
      notifyOperator(
        ctx.ui,
        "Too many attachments. Remove a chip first.",
        "warning",
      );
      return;
    }
    const token = attachmentChip(selection, draftKey());
    const item = { selection, ...(image ? { clipboard: image } : {}) };
    draft.set(token, item);
    return token;
  }

  function bindClipboard(ctx: ExtensionContext): void {
    clipboard?.captures.set(ctx.sessionManager, (value) => {
      if (!current(ctx) || /^\s*[!/]/u.test(ctx.ui.getEditorText())) return;
      if ("bytes" in value) {
        if (
          !value.bytes.byteLength ||
          value.bytes.byteLength > MAX_CLIPBOARD_BYTES
        ) {
          notifyOperator(
            ctx.ui,
            "Clipboard image exceeds the 20 MiB input limit.",
            "warning",
          );
          return;
        }
        if (!canSendImages(pi, ctx)) {
          notifyOperator(ctx.ui, IMAGE_UNAVAILABLE, "warning");
          return;
        }
        const ext =
          {
            "image/jpeg": "jpg",
            "image/png": "png",
            "image/webp": "webp",
            "image/gif": "gif",
          }[value.mimeType] ?? "png";
        return stage(
          ctx,
          {
            path: "Clipboard image." + ext,
            kind: "file",
            media: "image",
            mode: "attach",
          },
          value,
        );
      }
      if (
        value.paths.length > MAX_DRAFT_ATTACHMENTS ||
        !value.paths.every(usableAttachmentPath)
      ) {
        notifyOperator(
          ctx.ui,
          "These clipboard paths cannot be staged. Nothing was inserted.",
          "warning",
        );
        return;
      }
      const items: string[] = [];
      for (const raw of value.paths) {
        const path = relativeWorkspacePath(ctx.cwd, raw);
        const candidate = attachmentCandidate(
          path,
          path.endsWith("/") ? "directory" : "file",
        );
        const mode =
          candidate.media === "image" && canSendImages(pi, ctx)
            ? "attach"
            : "reference";
        const item = stage(ctx, { ...candidate, mode }, undefined, items);
        if (!item) {
          for (const previous of items) draft.delete(previous);
          return;
        }
        items.push(item);
      }
      return items.join(" ");
    });
  }

  pi.on("session_start", (_event, ctx) => {
    if (active) clear(active.ctx);
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    active = { ctx, id: ctx.sessionManager.getSessionId() };
    bindClipboard(ctx);
    ctx.ui.setWidget(
      SETTING_WIDGET,
      (tui, theme) => {
        const paint = promptHighlighter(
          theme,
          (token) => draft.get(token)?.selection.mode,
        );
        const style = clipboard?.styleDraft(
          ctx.sessionManager,
          (row, visual, lines, pastes, hardwareCursor) =>
            current(ctx)
              ? paint(row, visual, lines, pastes, hardwareCursor)
              : row,
        );
        if (active) active.unstyle = () => style?.dispose();
        return {
          render(width) {
            if (!current(ctx)) return [];
            style?.sync();
            const text = ctx.ui.getEditorText();
            const selected = [...draft].filter(([token]) =>
              text.includes(token),
            );
            const count = selected.filter(
              ([, item]) => item.selection.mode === "attach",
            ).length;
            const references = selected.length - count;
            if (!selected.length || width < 42) return [];
            const blocked =
              selected.some(([, item]) => activeMedia(item.selection)) &&
              !canSendImages(pi, ctx);
            const status = blocked
              ? theme.fg("warning", "Images unavailable on the selected model")
              : [
                  count ? theme.fg("borderAccent", count + " attach once") : "",
                  references
                    ? theme.fg("accent", references + " path only")
                    : "",
                ]
                  .filter(Boolean)
                  .join(theme.fg("dim", " · "));
            return [
              welcomeVisible() && welcomeGeometry(width, tui.terminal.rows)
                ? centerWelcomeLine(status, width)
                : status,
            ];
          },
          invalidate() {},
          dispose: () => style?.dispose(),
        };
      },
      { placement: "aboveEditor" },
    );
    active.unsubscribe = ctx.ui.onTerminalInput((data) => {
      if (
        !current(ctx) ||
        !clipboard?.draftHasFocus(ctx.sessionManager) ||
        !data.startsWith("\x1b[200~") ||
        !data.endsWith("\x1b[201~")
      )
        return;
      const text = data.slice(6, -6);
      const path = pastedAttachmentPath(text);
      const capture = clipboard.captures.get(ctx.sessionManager);
      if (path && capture && !/^\s*[!/]/u.test(ctx.ui.getEditorText())) {
        const result = capture({ paths: [path] });
        return result
          ? { data: "\x1b[200~" + result + " " + "\x1b[201~" }
          : { consume: true };
      }
      if (clipboard.pasteFromTerminal(ctx.sessionManager, text))
        return { consume: true };
    });
    addAutocomplete(ctx.ui, (base) =>
      attachmentAutocomplete(base, {
        search: async (query, signal) => {
          const scope = active;
          if (!scope || !current(ctx)) return [];
          const results = await attachmentCandidates(ctx, query, signal);
          return active === scope && current(ctx) ? results : [];
        },
        canAttach: (selection) =>
          activeMedia(selection) && !canSendImages(pi, ctx)
            ? IMAGE_UNAVAILABLE
            : true,
        select: (selection) => {
          if (
            selection.mode === "attach" &&
            activeMedia(selection) &&
            !canSendImages(pi, ctx)
          ) {
            notifyOperator(ctx.ui, IMAGE_UNAVAILABLE, "warning");
            return;
          }
          return stage(ctx, selection);
        },
      }),
    );
  });
  pi.on("session_tree", (_event, ctx) => {
    if (!current(ctx)) return;
    stop();
    draft.clear();
  });
  pi.on("model_select", (_event, ctx) => {
    if (!current(ctx)) return;
    stop(); // Visible draft is retained; an old approval is not.
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("agent_end", () => {
    stop();
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (used.has(ctx.sessionManager)) return { action: "stop" };
  });

  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive" || !current(ctx)) return;
    if (pending && !pending.controller.signal.aborted) {
      if (ctx.ui.getEditorText() === "") ctx.ui.setEditorText(event.text);
      notifyOperator(
        ctx.ui,
        "Wait for the prepared attachment turn to start.",
        "warning",
      );
      return { action: "handled" };
    }
    if (pending) stop();
    const bound = bindDraft(event.text, draft);
    if (!bound) {
      const text = stripImageChipIdentity(event.text);
      return text === event.text ? undefined : { action: "transform", text };
    }
    bound.text = stripImageChipIdentity(bound.text);
    const restore = (message: string) => {
      if (!current(ctx)) return;
      if (ctx.ui.getEditorText() === "") ctx.ui.setEditorText(event.text);
      notifyOperator(ctx.ui, message + " " + NOTICE, "warning");
    };
    if (!bound.attachments.length) {
      stageAttachmentTitle(ctx, event.text, bound.text, bound.titleProse);
      return { action: "transform", text: bound.text };
    }
    if (
      event.streamingBehavior ||
      !ctx.isIdle() ||
      selected ||
      event.images?.length
    ) {
      restore(
        "Wait for the current turn to finish before sending attachments.",
      );
      return { action: "handled" };
    }
    const destination = physicalDestination(ctx.model);
    if (
      !clipboard ||
      !destination ||
      !attachmentTransportSupported(destination)
    ) {
      restore("Choose a model whose attachment recipient Harmony can verify.");
      return { action: "handled" };
    }
    if (!scratch) {
      restore("The session’s private temporary storage is unavailable.");
      return { action: "handled" };
    }
    stop();
    const controller = new AbortController();
    selected = controller;
    const signal = ctx.signal
      ? AbortSignal.any([controller.signal, ctx.signal])
      : controller.signal;
    const owner = ctx.sessionManager;
    const session = owner.getSessionId();
    const scope = active;
    const leaf = owner.getLeafId();
    let projectedLeaf: string | undefined;
    let checkPolicyScope: (() => void) | undefined;
    let retained: Retained | undefined;
    const check = (now: ExtensionContext) => {
      signal.throwIfAborted();
      now.signal?.throwIfAborted();
      checkPolicyScope?.();
      if (
        active !== scope ||
        !current(now) ||
        now.sessionManager !== owner ||
        owner.getSessionId() !== session ||
        process.env.HARMONY_PERMISSION_RULES !== rules ||
        (rules !== undefined && !authority.check(now)) ||
        !sameDestination(now.model, destination) ||
        owner.getLeafId() !== (projectedLeaf ?? leaf)
      )
        throw new Error("Attachment scope changed.");
    };
    try {
      checkPolicyScope = readAuthority(ctx);
      check(ctx);
      const loaded: Loaded[] = [];
      let size = 0;
      for (const item of bound.attachments) {
        const object = item.selection;
        if (activeMedia(object) && !canSendImages(pi, ctx))
          throw new Error(IMAGE_UNAVAILABLE);
        if (item.clipboard) {
          const native = clipboard;
          if (!native)
            throw new Error(
              "Clipboard attachments are not available in this Pi build.",
            );
          const approved = await reviewClipboard(
            ctx,
            "Send this clipboard image?",
            [
              "Image: " + quotedField(attachmentName(object)),
              "Recipient: " + quotedField(recipientLabel(destination)),
              "Send now and keep a copy in private temporary storage until the session or model changes. The image is not saved in the session history.",
            ].join("\n"),
            "Send image once",
            signal,
          );
          check(ctx);
          if (!approved) throw new Error("Clipboard attachment was cancelled.");
          const processed = await native.process(
            item.clipboard.bytes,
            item.clipboard.mimeType,
            {
              autoResizeImages:
                (pi.getSettings() as Settings).images?.autoResize !== false,
              resizeOptions: ctx.model?.inputLimits?.images?.resize,
            },
          );
          if (!processed.ok)
            throw new Error(
              "The clipboard image could not fit the image limits.",
            );
          loaded.push({
            name: attachmentName(object),
            content: [
              {
                type: "image",
                mimeType: processed.mimeType,
                data: processed.data,
              },
            ],
            async validate() {
              check(ctx);
              if (!canSendImages(pi, ctx)) throw new Error(IMAGE_UNAVAILABLE);
            },
          });
        } else {
          const kind =
            object.kind === "directory"
              ? "directory"
              : object.media === "image"
                ? "image"
                : object.media === "pdf"
                  ? object.pdfView === "image"
                    ? "pdf-image"
                    : "pdf-text"
                  : "text";
          if (object.media === "unsupported")
            throw new Error("This format can only be inserted as a reference.");
          const file = await materializeAttachment(
            ctx,
            {
              path: object.path,
              kind,
              start: object.range?.start,
              end: object.range?.end,
              page: object.page,
            },
            {
              destination,
              signal,
              assertCurrent: () => check(ctx),
              primaryCurrent: () => authority.check(ctx),
            },
          );
          const resizeOptions = ctx.model?.inputLimits?.images?.resize;
          if (
            resizeOptions &&
            file.content.some((part) => part.type === "image")
          ) {
            if (!clipboard)
              throw new Error(
                "This Pi build cannot verify the model’s image limits.",
              );
            for (const part of file.content)
              if (part.type === "image") {
                const image = await clipboard.process(
                  Buffer.from(part.data, "base64"),
                  part.mimeType,
                  {
                    autoResizeImages: true,
                    resizeOptions,
                  },
                );
                check(ctx);
                if (!image.ok)
                  throw new Error(
                    "The image cannot fit the selected model’s limits.",
                  );
                part.data = image.data;
                part.mimeType = image.mimeType;
              }
          }
          const name = attachmentName(object);
          const first = file.content[0];
          if (first?.type === "text" && first.text.startsWith(file.label)) {
            first.text =
              "Attached " +
              quotedField(name) +
              first.text.slice(file.label.length);
          }
          loaded.push({ name, ...file });
        }
        check(ctx);
        size += inlineAttachmentSize(loaded.at(-1)!.content);
        if (size > MAX_ATTACHMENT_PAYLOAD)
          throw new Error(
            "The attachments exceed the turn’s 5 MiB payload limit.",
          );
      }
      check(ctx);
      retained = await scratch.retainAttachments(
        ctx,
        loaded.map((item) => temporaryAttachment(item.name, item.content)),
        () => check(ctx),
      );
      check(ctx);
      const text =
        bound.text +
        "\n\nTemporary copies for this session (use harmony_view for images or harmony_read for text):\n" +
        retained.paths.map((path) => "- " + JSON.stringify(path)).join("\n");
      const next: Pending = {
        manager: owner,
        session,
        leaf,
        text,
        destination,
        controller,
        loaded,
        retained,
        armed: false,
        check(now) {
          projectedLeaf = next.projectedLeaf;
          check(now);
        },
      };
      next.expires = setTimeout(() => {
        if (pending !== next) return;
        if (!next.armed) {
          stop();
          return;
        }
        // before_agent_start already accepted this exact prompt. Leave the
        // aborted stage visible to context so it cannot send bare receipts.
        next.controller.abort();
        next.loaded = [];
        void next.retained.discard().catch(() => {});
      }, 30_000);
      next.expires.unref();
      pending = next;
      stageAttachmentTitle(ctx, event.text, next.text, undefined);
      return { action: "transform", text: next.text };
    } catch (error) {
      controller.abort();
      await retained?.discard().catch(() => {});
      restore(
        error instanceof Error && error.message.length <= 280
          ? error.message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
          : "Attachment preparation failed.",
      );
      return { action: "handled" };
    } finally {
      if (selected === controller) selected = undefined;
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    const stage = pending;
    const blocked = invalidated.get(ctx.sessionManager);
    if (!stage) {
      if (
        current(ctx) &&
        event.messageType === "user" &&
        blocked?.delete(event.prompt)
      ) {
        notifyOperator(
          ctx.ui,
          "The attachment request was cancelled or expired. " + NOTICE,
          "warning",
        );
        ctx.abort();
      }
      return;
    }
    if (
      event.messageType !== "user" ||
      event.prompt !== stage.text ||
      event.images?.length
    ) {
      stop();
      if (current(ctx)) {
        notifyOperator(
          ctx.ui,
          "The prompt changed before sending. " + NOTICE,
          "warning",
        );
        ctx.abort();
      }
      return;
    }
    try {
      stage.check(ctx);
      blocked?.delete(stage.text);
      stage.armed = true;
    } catch {
      stop();
      notifyOperator(
        ctx.ui,
        "Attachment authority changed. " + NOTICE,
        "warning",
      );
      ctx.abort();
    }
  });
  pi.on("context", async (event, ctx) => {
    const stage = pending;
    if (!stage?.armed || !current(ctx)) return;
    pending = undefined; // A later model step, retry or reopened history cannot replay the bytes.
    clearTimeout(stage.expires);
    try {
      const latest = event.messages.at(-1);
      const branch = ctx.sessionManager.getBranch();
      const entry = branch.at(-1);
      const original =
        stage.leaf === null
          ? -1
          : branch.findIndex((row) => row.id === stage.leaf);
      // Pi may persist an automatic tool declaration or system prompt
      // between the previous leaf and the user's newly submitted message.
      const ancestry =
        (stage.leaf === null || original >= 0) &&
        branch
          .slice(original + 1, -1)
          .every(
            (row) => row.type === "message" && row.message.role === "system",
          );
      if (
        !latest ||
        latest.role !== "user" ||
        userPromptText(latest.content) !== stage.text ||
        !entry ||
        entry.type !== "message" ||
        entry.message.role !== "user" ||
        userPromptText(entry.message.content) !== stage.text ||
        !ancestry ||
        ctx.sessionManager !== stage.manager ||
        ctx.sessionManager.getSessionId() !== stage.session
      ) {
        throw new Error("This prompt no longer matches the attachment draft.");
      }
      stage.projectedLeaf = entry.id;
      stage.check(ctx);
      for (const item of stage.loaded) await item.validate();
      stage.check(ctx);
      stage.retained.assertCurrent();
      const content = stage.loaded.flatMap((item) => item.content);
      if (
        content.some((item) => item.type === "image") &&
        !canSendImages(pi, ctx)
      )
        throw new Error(IMAGE_UNAVAILABLE);
      const marker = "Harmony attachment transport " + draftKey();
      const release = bindAttachmentTransport(
        ctx.modelRegistry,
        stage.session,
        marker,
        stage.destination,
        () => {
          stage.check(ctx);
          stage.retained.assertCurrent();
        },
      );
      if (!release)
        throw new Error(
          "The physical attachment transport could not be verified.",
        );
      transport = { controller: stage.controller, release };
      used.add(ctx.sessionManager);
      draft.clear();
      return {
        messages: [
          ...event.messages.slice(0, -1),
          {
            ...latest,
            content: [
              { type: "text", text: stage.text },
              ...content,
              { type: "text", text: marker },
            ],
          },
        ],
      };
    } catch {
      notifyOperator(
        ctx.ui,
        "The attachment scope changed before sending. " + NOTICE,
        "warning",
      );
      ctx.abort();
    } finally {
      if (transport?.controller !== stage.controller) {
        stage.controller.abort();
        await stage.retained.discard().catch(() => {});
      }
    }
  });
  return ready;
}
