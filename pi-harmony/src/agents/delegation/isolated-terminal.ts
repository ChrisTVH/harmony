import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { withScriptScope } from "../../codemode/authority.ts";
import { verifyNativeBinary } from "../../codemode/native-backend.ts";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import { TerminalClient, WAIT_SLICE_MS } from "../../terminal/client.ts";
import {
  parseTerminalResult,
  supportsTerminalReview,
} from "../../terminal/schema.ts";
import type { ReviewRead } from "./job.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const PROCESS_MS = 4000;
const OUTPUT_BYTES = 2048;
const MAX_PAGES = 16;
const MAX_COMMAND_BYTES = 1024;
const clients = new WeakMap<object, TerminalClient>();
const PrivateWait = Type.Object({
  terminal_wait_without_output: Type.Literal(true),
});
const Checked = Type.Object(
  { checked: Type.Literal(true) },
  { additionalProperties: false },
);

export function validSecondaryTerminalCommand(command: string): boolean {
  return (
    !!command.trim() &&
    Buffer.byteLength(command) <= MAX_COMMAND_BYTES &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command)
  );
}

export function isolatedSecondaryTerminalEnabled(root: string): boolean {
  const configured = process.env.HARMONY_TERMINAL_ROOT;
  if (
    process.platform !== "linux" ||
    process.env.HARMONY_TERMINAL_MODE !== "isolated" ||
    process.env.HARMONY_TERMINAL_TRUSTED === "1" ||
    !isAbsolute(process.env.HARMONY_BIN ?? "") ||
    !configured ||
    !isAbsolute(configured)
  )
    return false;
  try {
    return realpathSync(configured) === root;
  } catch {
    return false;
  }
}

/** Never mount the live workspace, attach to another job, or return a session handle. */
export async function runIsolatedSecondaryTerminal(
  ctx: ExtensionContext,
  scope: {
    workspace: DelegationWorkspace;
    recipient: string;
    commands: readonly string[];
  },
  command: string,
  signal: AbortSignal,
  check: (signal: AbortSignal) => Promise<void>,
  pauseReview: ReviewRead,
): Promise<object> {
  if (
    !validSecondaryTerminalCommand(command) ||
    !scope.commands.includes(command)
  )
    return { status: "not_permitted" };
  const binary = process.env.HARMONY_BIN;
  const configured = process.env.HARMONY_TERMINAL_ROOT;
  if (
    !ctx.hasUI ||
    !isolatedSecondaryTerminalEnabled(scope.workspace.root) ||
    !binary ||
    scope.workspace.root === "/"
  ) {
    throw new Error(
      "The secondary requires an enabled isolated Terminal and an operator.",
    );
  }
  const pin = verifyNativeBinary(binary);
  const physicalRoot = scope.workspace.root;
  const checkRoot = () => {
    const root = statSync(physicalRoot, { bigint: true });
    if (
      realpathSync(physicalRoot) !== physicalRoot ||
      !root.isDirectory() ||
      String(root.dev) !== scope.workspace.root_identity[0] ||
      String(root.ino) !== scope.workspace.root_identity[1]
    ) {
      throw new Error("The isolated secondary Terminal project changed.");
    }
  };
  const owner = ctx.sessionManager;
  const staticCheck = (active: AbortSignal) => {
    active.throwIfAborted();
    pin();
    checkRoot();
    if (
      !isolatedSecondaryTerminalEnabled(scope.workspace.root) ||
      process.env.HARMONY_TERMINAL_ROOT !== configured ||
      process.env.HARMONY_BIN !== binary ||
      ctx.sessionManager !== owner ||
      !scope.commands.includes(command)
    )
      throw new Error("The isolated secondary Terminal scope changed.");
  };
  const verify = async (active: AbortSignal) => {
    staticCheck(active);
    await check(active);
    staticCheck(active);
  };
  await verify(signal);
  const previous = clients.get(owner);
  if (previous) {
    if (!previous.isClosed || !(await previous.retire())) {
      throw new Error(
        "The previous isolated secondary Terminal is still shutting down.",
      );
    }
    if (clients.get(owner) === previous) clients.delete(owner);
    await verify(signal);
    if (clients.has(owner))
      throw new Error("An isolated secondary Terminal is already active.");
  }
  const client = new TerminalClient("/", scope.workspace.root, [], 8000);
  clients.set(owner, client);
  const stop = () => {
    void client.retire();
  };
  signal.addEventListener("abort", stop, { once: true });
  let started = false;
  let closed: boolean;
  let result: object | undefined;
  try {
    const send = async (
      op: string,
      params: unknown,
      active: AbortSignal,
      onDispatch?: () => void,
    ) => {
      await verify(active);
      return await withScriptScope(owner, "isolated-secondary-terminal", () =>
        client.request(op, params, active, () => staticCheck(active), {
          onDispatch,
        }),
      );
    };
    const capabilities = await send("capabilities", undefined, signal);
    if (
      !supportsTerminalReview(capabilities, true) ||
      !Value.Check(PrivateWait, capabilities)
    ) {
      throw new Error("The backend does not support isolated terminal review.");
    }
    const expected = {
      cwd: scope.workspace.root,
      command,
      shell: "sh" as const,
      tty: false,
      timeout_ms: PROCESS_MS,
      isolatedFiles: [],
    };
    await verify(signal);
    const preview = await withScriptScope(
      owner,
      "isolated-secondary-terminal",
      () =>
        client.prepareReviewed(
          {
            command,
            shell: expected.shell,
            workdir: ".",
            tty: false,
            wait_ms: WAIT_SLICE_MS,
            timeout_ms: PROCESS_MS,
          },
          expected,
          () => staticCheck(signal),
          signal,
        ),
    );
    const ticket = { ticket: preview.ticket };
    const accepted = await pauseReview((review) =>
      reviewChoice(
        ctx,
        "Run one isolated secondary command?",
        [
          "Secondary and output recipient: " + quotedField(scope.recipient),
          "Project: " + quotedField(scope.workspace.root),
          "No project files, host network, home, interactive input, or persistent jobs.",
          "Shell: /bin/sh. Process limit: 4 seconds. Output limit: 2 KiB.",
          "Command: " + quotedField(command),
        ].join("\n"),
        "Run exactly this command",
        review,
        async (active) => {
          const checked = await send("terminal.check_prepared", ticket, active);
          if (!Value.Check(Checked, checked))
            throw new Error("The backend did not verify the isolated command.");
          await verify(active);
        },
      ),
    );
    if (accepted !== "once") {
      result = { status: "not_approved" };
    } else {
      let page = parseTerminalResult(
        await send(
          "terminal.exec_prepared",
          {
            ...ticket,
            wait_without_output: true,
          },
          signal,
          () => {
            started = true;
          },
        ),
        0,
      );
      const sessionId = page.session_id;
      const chunks: Buffer[] = [];
      let remaining = OUTPUT_BYTES;
      let truncated = false;
      for (let n = 0; n < MAX_PAGES; n++) {
        await verify(signal);
        const done = page.state !== "running" && page.state !== "stopping";
        if ("output_redacted" in page) {
          if (!done)
            throw new Error(
              "The command did not finish inside the private wait.",
            );
          // Completion was observed, but the backend withheld the output.
          // Report no process metadata and never retry the command.
          result = { status: "terminal_output_withheld" };
          break;
        }
        const bytes = Buffer.from(page.output);
        if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
        truncated ||= bytes.length > remaining || page.dropped_bytes > 0;
        remaining = Math.max(0, remaining - bytes.length);
        if (done && (!page.more_output || remaining === 0)) {
          result = {
            kind: "untrusted_isolated_terminal_output",
            state: page.state,
            exit_code: page.exit_code,
            signal: page.signal,
            output: new TextDecoder().decode(Buffer.concat(chunks), {
              stream: truncated,
            }),
            truncated: truncated || page.more_output,
          };
          break;
        }
        if (n + 1 < MAX_PAGES)
          page = parseTerminalResult(
            await send(
              "terminal.write_stdin",
              {
                session_id: sessionId,
                wait_ms: page.more_output ? 0 : WAIT_SLICE_MS,
              },
              signal,
            ),
            0,
            sessionId,
          );
      }
      if (!result)
        throw new Error(
          "The command exceeded the private output collection budget.",
        );
    }
  } catch (cause) {
    if (started)
      throw new Error(
        "The isolated command outcome is unknown. Shutdown requested; do not retry automatically.",
        { cause },
      );
    throw cause;
  } finally {
    signal.removeEventListener("abort", stop);
    closed = await client.retire();
    if (closed && clients.get(owner) === client) clients.delete(owner);
  }
  if (!closed)
    throw new Error(
      "Isolated secondary Terminal is still shutting down; do not retry.",
    );
  await verify(signal);
  return result;
}
