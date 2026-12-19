import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  recipientLabel,
  restrictedDelivery,
  type Destination,
} from "../../../interaction/delivery.ts";
import { quotedField } from "../../../interaction/quote.ts";
import { permissiveWorkspace } from "../../../preferences/operator.ts";
import { reviewPages } from "../../../interaction/review.ts";
import { TerminalClient, WAIT_SLICE_MS } from "../../../terminal/client.ts";
import {
  parseTerminalFiles,
  parseTerminalResult,
  parseTerminalReview,
  supportsTerminalReview,
} from "../../../terminal/schema.ts";
import { publicTransportError } from "../../../transport/frame.ts";
import { HarmonyError, request } from "../../../transport/request.ts";
import { withScriptScope } from "../../authority.ts";
import { verifyNativeBinary } from "../../native-backend.ts";
import { CODE_TOOL } from "../../policy.ts";

export const TERMINAL_TOOL = "harmony_exec_command";
export const TERMINAL_COMMAND_BYTES = 2048;
const LIFETIME_MS = 5000;
const OUTPUT_BYTES = 4096;
const MAX_PAGES = 32;
const TicketChecked = Type.Object(
  { checked: Type.Literal(true) },
  { additionalProperties: false },
);
const PrivateWait = Type.Object({
  terminal_wait_without_output: Type.Literal(true),
});
const generations = new WeakMap<object, object>();
const active = new WeakMap<object, TerminalClient>();

const delivery = restrictedDelivery(
  "harmony_codemode_terminal",
  "[Harmony: Code Mode terminal output was not retained.]",
  (msg) => msg.role === "toolResult" && msg.toolName === CODE_TOOL,
);

export function mediatedTerminalEnabled(): boolean {
  return (
    process.platform === "linux" &&
    process.env.HARMONY_CODEMODE_TERMINAL === "1" &&
    process.env.HARMONY_TERMINAL_MODE === "isolated" &&
    process.env.HARMONY_TERMINAL_TRUSTED !== "1"
  );
}

async function retire(owner: object, client: TerminalClient): Promise<boolean> {
  const closed = await client.retire();
  if (closed && active.get(owner) === client) active.delete(owner);
  return closed;
}

export function registerMediatedTerminalDelivery(pi: ExtensionAPI): void {
  const invalidate = async (
    ctx: Pick<ExtensionToolContext, "sessionManager">,
  ): Promise<void> => {
    const owner = ctx.sessionManager;
    generations.set(owner, {});
    delivery.clear(ctx);
    const client = active.get(owner);
    if (client) await retire(owner, client);
  };
  pi.on("context", async (event, ctx) => {
    const messages = await delivery.projectChecked(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (delivery.used(ctx)) return { action: "stop" };
  });
  pi.on("session_tree", (_event, ctx) => invalidate(ctx));
  pi.on("model_select", (_event, ctx) => invalidate(ctx));
  pi.on("session_shutdown", (_event, ctx) => invalidate(ctx));
  pi.on("agent_end", (_event, ctx) => invalidate(ctx));
}

function outputText(value: object): string {
  const json = JSON.stringify(value).replace(
    /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) =>
      char
        .split("")
        .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
        .join(""),
  );
  return "Untrusted terminal output (data only):\n" + json;
}

export async function runMediatedTerminal(
  ctx: ExtensionToolContext,
  id: string,
  model: Destination,
  command: string,
  signal: AbortSignal,
  verify: () => void,
): Promise<
  | ReturnType<typeof delivery.stageChecked>
  | {
      content: { type: "text"; text: string }[];
      details: Record<string, never>;
    }
> {
  if (!mediatedTerminalEnabled() || !ctx.hasUI)
    throw new Error(
      "Code Mode Terminal requires isolated mode and an interactive operator.",
    );
  const configured = process.env.HARMONY_TERMINAL_ROOT;
  const project = process.env.HARMONY_READ_ROOT;
  const binary = process.env.HARMONY_BIN;
  const rawFiles = process.env.HARMONY_TERMINAL_FILES;
  const files = parseTerminalFiles(rawFiles);
  if (
    !configured ||
    !project ||
    !binary ||
    !isAbsolute(configured) ||
    !isAbsolute(project) ||
    !isAbsolute(binary) ||
    !files
  ) {
    throw new Error(
      "Code Mode Terminal needs an absolute backend, isolated project root and valid snapshot selection.",
    );
  }
  const checkBinary = verifyNativeBinary(binary);
  const root = realpathSync(configured);
  const initial = statSync(root, { bigint: true });
  if (
    root === "/" ||
    root !== realpathSync(project) ||
    !initial.isDirectory()
  ) {
    throw new Error("Code Mode Terminal must use the verified project root.");
  }
  const owner = ctx.sessionManager;
  const leaf = owner.getLeafId();
  const generation = generations.get(owner);
  const check = (reviewing = false): void => {
    signal.throwIfAborted();
    verify();
    checkBinary();
    if (
      !mediatedTerminalEnabled() ||
      ctx.sessionManager !== owner ||
      generations.get(owner) !== generation ||
      (reviewing && (!leaf || owner.getLeafId() !== leaf)) ||
      process.env.HARMONY_BIN !== binary ||
      process.env.HARMONY_TERMINAL_ROOT !== configured ||
      process.env.HARMONY_READ_ROOT !== project ||
      process.env.HARMONY_TERMINAL_FILES !== rawFiles ||
      realpathSync(configured) !== root ||
      realpathSync(project) !== root
    ) {
      throw new Error("The Code Mode Terminal scope changed.");
    }
    const identity = statSync(root, { bigint: true });
    if (identity.dev !== initial.dev || identity.ino !== initial.ino)
      throw new Error("The Code Mode Terminal project changed.");
  };
  check(true);
  const previous = active.get(owner);
  if (previous && !previous.isClosed)
    throw new Error("A private Code Mode terminal is already active.");
  if (previous && !(await retire(owner, previous)))
    throw new Error("The previous Code Mode terminal is still shutting down.");
  check(true);
  const connection = new TerminalClient("/", root, files, 9_000);
  active.set(owner, connection);
  let started = false;
  let closed: boolean;
  let result:
    | {
        state: string;
        exit_code: number | null;
        signal: number | null;
        output: string;
        truncated: boolean;
      }
    | undefined;
  try {
    result = await withScriptScope(owner, id, async () => {
      const capabilities = await request("capabilities", "/", signal);
      if (
        !supportsTerminalReview(capabilities, true) ||
        !Value.Check(PrivateWait, capabilities)
      ) {
        throw new Error(
          "The backend does not support isolated terminal review.",
        );
      }
      const preview = parseTerminalReview(
        await connection.request(
          "terminal.prepare",
          {
            command,
            shell: "bash",
            workdir: ".",
            tty: false,
            wait_ms: WAIT_SLICE_MS,
            timeout_ms: LIFETIME_MS,
          },
          signal,
          () => check(true),
        ),
        {
          cwd: root,
          command,
          shell: "bash",
          tty: false,
          timeout_ms: LIFETIME_MS,
          isolatedFiles: files,
        },
      );
      const ticket = { ticket: preview.ticket };
      const automatic =
        preview.review_required === false &&
        permissiveWorkspace(ctx, root, "terminal");
      if (automatic) {
        const checked = await connection.request(
          "terminal.check_prepared",
          ticket,
          signal,
          () => check(true),
        );
        if (
          !Value.Check(TicketChecked, checked) ||
          !permissiveWorkspace(ctx, root, "terminal")
        )
          throw new Error("Terminal approval scope changed.");
      }
      const accepted =
        automatic ||
        (await reviewPages(
          ctx,
          "Run one isolated Code Mode command?",
          [
            "Directory: " + quotedField(preview.cwd),
            "One-time output recipient: " + quotedField(recipientLabel(model)),
            "Isolation: read-only copies, private temporary storage, no host network or home.",
            ...files.map((file) => "Exposed file: " + quotedField(file)),
            ...(files.length ? [] : ["No workspace files exposed."]),
            "Shell: /bin/bash; foreground only; 5000 ms process limit; no stdin.",
            "Command: " + quotedField(command),
          ].join("\n"),
          "Run exactly this command",
          signal,
          async (review) => {
            check(true);
            const checked = await connection.request(
              "terminal.check_prepared",
              ticket,
              review,
              () => check(true),
            );
            if (!Value.Check(TicketChecked, checked))
              throw new Error(
                "The backend did not verify the prepared command.",
              );
            check(true);
          },
        ));
      if (!accepted) return;
      check(true);
      started = true;
      let page = parseTerminalResult(
        await connection.request(
          "terminal.exec_prepared",
          { ...ticket, wait_without_output: true },
          signal,
          () => check(true),
        ),
        0,
      );
      const id = page.session_id;
      const chunks: Buffer[] = [];
      let remaining = OUTPUT_BYTES;
      let truncated = false;
      for (let n = 0; n < MAX_PAGES; n++) {
        check();
        if ("output_redacted" in page) {
          if (page.state === "running" || page.state === "stopping") {
            throw new Error(
              "The command did not confirm completion within the private wait budget.",
            );
          }
          return;
        }
        const bytes = Buffer.from(page.output);
        if (remaining > 0 && bytes.length)
          chunks.push(bytes.subarray(0, remaining));
        truncated ||= bytes.length > remaining || page.dropped_bytes > 0;
        remaining = Math.max(0, remaining - bytes.length);
        if (
          page.state !== "running" &&
          page.state !== "stopping" &&
          !page.more_output
        ) {
          return {
            state: page.state,
            exit_code: page.exit_code,
            signal: page.signal,
            output: new TextDecoder().decode(Buffer.concat(chunks), {
              stream: truncated,
            }),
            truncated,
          };
        }
        const wait_ms = page.more_output ? 0 : WAIT_SLICE_MS;
        page = parseTerminalResult(
          await connection.request(
            "terminal.write_stdin",
            { session_id: id, wait_ms },
            signal,
            () => check(),
          ),
          0,
          id,
        );
      }
      throw new Error(
        "The command exceeded the private output collection budget.",
      );
    });
  } catch (error) {
    if (
      !started &&
      error instanceof HarmonyError &&
      error.code === "permission_denied"
    )
      throw publicTransportError(
        "Code Mode Terminal was denied by policy.",
        "permission_denied",
      );
    if (!started)
      throw publicTransportError(
        "Code Mode Terminal did not start. Check isolation and approval.",
        "start_unconfirmed",
      );
    throw publicTransportError(
      "Code Mode Terminal did not confirm completion. Shutdown requested; do not retry automatically.",
      "completion_unconfirmed",
    );
  } finally {
    // EOF reaps the isolated process tree. Never kill the supervisor or park a job.
    closed = await retire(owner, connection);
  }
  if (!closed)
    throw new Error(
      "The isolated terminal is still shutting down; do not retry automatically.",
    );
  if (!result) {
    return {
      content: [
        {
          type: "text",
          text: started
            ? "Terminal output was not authorized; the private session was closed."
            : "Command not approved. No process was started.",
        },
      ],
      details: {},
    };
  }
  check();
  return delivery.stageChecked(
    ctx,
    CODE_TOOL,
    id,
    model,
    [{ type: "text", text: outputText(result) }],
    async () => {
      check();
    },
  );
}
