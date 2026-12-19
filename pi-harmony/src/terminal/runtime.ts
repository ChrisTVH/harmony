import { notifyOperator } from "../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelSelectEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { collectScratchArtifact, CAPTURE_TIMEOUT } from "./artifact.ts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";

import { request } from "../transport/request.ts";
import { automaticReview } from "../permissions/policy.ts";
import {
  approvalEnded,
  directReview,
  type ReviewAuthority,
} from "../interaction/review.ts";
import { MAX_WAIT_MS, TerminalClient, WAIT_SLICE_MS } from "./client.ts";
import {
  harnessPreferences,
  permissiveWorkspace,
  toolPreferences,
} from "../preferences/operator.ts";
import { TerminalJobs } from "./jobs.ts";

import {
  parseTerminalFiles,
  parseTerminalResult,
  parseTerminalStatus,
  supportsStdoutCapture,
  supportsTerminalJobs,
  supportsTerminalReview,
  type TerminalResult,
} from "./schema.ts";
import { quotedField as quoted } from "../interaction/quote.ts";

import {
  physicalDestination,
  recipientLabel,
  sameDestination,
  type Destination,
} from "../interaction/delivery.ts";
import {
  POLICY_CHANGED,
  RESERVED_OUTPUT,
  TERMINAL_DECLINED,
  TERMINAL_REVIEW_INTERRUPTED,
  terminalDelivery,
  transientTerminal,
} from "./delivery.ts";

import { isTemporaryModelChange } from "../agents/primary/model-transition.ts";

import type { ScratchAccess } from "../scratch/runtime.ts";
import { positiveId, type CommandRoute } from "../commands/router.ts";
import { TERMINAL_STATUS_TOOL } from "../interaction/workspace-query-group.ts";

const EXEC = "harmony_exec_command";
const INPUT = "harmony_write_stdin";

const TicketChecked = Type.Object(
  { checked: Type.Literal(true) },
  { additionalProperties: false },
);
const ScratchPaths = Type.Array(Type.String({ minLength: 1, maxLength: 240 }), {
  maxItems: 4,
  uniqueItems: true,
  description:
    "Exact /tmp/harmony/ file paths from harmony_scratch to copy read-only under /tmp/harmony/inputs/ (8 KiB total).",
});

function bytes(value: string, limit: number, field: string): void {
  if (Buffer.byteLength(value, "utf8") > limit)
    throw new Error(`${field} exceeds ${limit} UTF-8 bytes.`);
}

async function ask(
  ctx: ExtensionContext,
  title: string,
  message: string,
  scope: ReviewAuthority,
  signal?: AbortSignal,
): Promise<void> {
  if (!ctx.hasUI)
    throw new Error(
      "Terminal action requires operator approval in an interactive Pi session.",
    );
  if (
    !(await directReview(TERMINAL_REVIEW_INTERRUPTED)(
      ctx,
      title,
      message,
      "Allow exactly this action",
      signal,
      scope,
    ))
  ) {
    throw approvalEnded(
      signal,
      ctx,
      TERMINAL_DECLINED,
      TERMINAL_REVIEW_INTERRUPTED,
    );
  }
}

function contained(root: string, cwd: string): boolean {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

const wait = Type.Optional(
  Type.Integer({
    minimum: 0,
    maximum: MAX_WAIT_MS,
    description:
      "Milliseconds to wait for output or exit (default at start comes from operator preferences (baseline 5000); default for input is 100, with at most 750 for input, EOF or cancel).",
  }),
);

export function createTerminalRuntime(
  pi: Pick<ExtensionAPI, "appendEntry">,
  scratch?: ScratchAccess,
) {
  const configured = process.env.HARMONY_TERMINAL_ROOT;
  const mode = process.env.HARMONY_TERMINAL_MODE;
  if (process.platform !== "linux" || !configured || !isAbsolute(configured))
    return;
  const files =
    mode === "isolated"
      ? parseTerminalFiles(process.env.HARMONY_TERMINAL_FILES)
      : undefined;
  if (
    mode !== undefined
      ? files === undefined
      : process.env.HARMONY_TERMINAL_TRUSTED !== "1"
  )
    return;
  let root: string;
  try {
    root = realpathSync(configured);
    if (root === "/" || !statSync(root).isDirectory()) return;
  } catch {
    return;
  }

  let client: TerminalClient | undefined;
  let jobs: TerminalJobs | undefined;
  let compatible = false;
  let captureSupported = false;
  let clientPolicy: string | undefined;
  let owner: Destination | undefined;
  let parked: Destination | undefined;
  let epoch = 0;
  let nextJob = 0;
  let activeRequests = 0;

  function trackedTool<S extends TSchema, D, R>(
    tool: ToolDefinition<S, D, R>,
  ): ToolDefinition<S, D, R> {
    return {
      ...tool,
      async execute(...args) {
        activeRequests++;
        try {
          return await tool.execute(...args);
        } finally {
          activeRequests--;
        }
      },
    };
  }

  const retire = async (
    ctx: ExtensionContext,
    shutdown: boolean,
  ): Promise<void> => {
    epoch++;
    owner = undefined;
    parked = undefined;
    jobs?.clear();
    jobs = undefined;
    terminalDelivery.clear(ctx);
    compatible = false;
    const current = client;
    if (current && !(await current.retire()) && shutdown)
      current.releaseRetired();
  };
  const onModelSelect = (event: ModelSelectEvent, ctx: ExtensionContext) => {
    if (!client || client.isClosed || !owner) return;
    if (
      isTemporaryModelChange(event, ctx) &&
      process.env.HARMONY_PERMISSION_RULES === clientPolicy
    ) {
      if (
        parked &&
        sameDestination(event.previousModel, parked) &&
        sameDestination(event.model, owner)
      ) {
        parked = undefined;
        return;
      }
      if (
        !parked &&
        jobs?.hasPending() &&
        sameDestination(event.previousModel, owner)
      ) {
        const next = physicalDestination(event.model);
        if (next) {
          parked = next;
          terminalDelivery.clear(ctx);
          return;
        }
      }
    }
    return retire(ctx, false);
  };

  function scoped(
    ctx: ExtensionContext,
    destination: Destination,
    epochAtStart: number,
    signal?: AbortSignal,
  ): () => void {
    const sameBranch = terminalDelivery.fence(ctx);
    return () => {
      signal?.throwIfAborted();
      ctx.signal?.throwIfAborted();
      if (
        epoch !== epochAtStart ||
        !sameBranch() ||
        !sameDestination(ctx.model, destination)
      ) {
        throw new Error("The terminal branch or model recipient changed.");
      }
    };
  }

  function scopedPolicy(
    ctx: ExtensionContext,
    connection: TerminalClient,
    scopeEpoch: number,
    policy: string | undefined,
    assertCurrent: () => void,
  ): () => void {
    return () => {
      if (process.env.HARMONY_PERMISSION_RULES !== policy) {
        if (scopeEpoch === epoch && client === connection)
          void retire(ctx, false);
        throw new Error(POLICY_CHANGED);
      }
      assertCurrent();
    };
  }

  const exec = trackedTool({
    name: EXEC,
    label: "Harmony Terminal",
    executionMode: "sequential",
    description:
      (files === undefined
        ? "Run a command in the trusted local project after operator approval."
        : "Run a command in an isolated Linux shell with a read-only snapshot of selected files, private temporary storage and no host network.") +
      " If the initial wait expires, the same command keeps running in the background within its approved lifetime. " +
      "Use harmony_terminal_status with its session ID to check progress without consuming output, or harmony_write_stdin to collect output, send input or cancel.",
    parameters: Type.Object({
      command: Type.String({
        minLength: 1,
        maxLength: 8192,
        description: "Command passed to the selected shell.",
      }),
      shell: Type.Optional(
        Type.Union([Type.Literal("bash"), Type.Literal("sh")], {
          description: "Interpreter (default bash in Pi).",
        }),
      ),
      workdir: Type.Optional(
        Type.String({
          description:
            "Working directory relative to Pi's current directory, or an absolute path inside the trusted workspace.",
        }),
      ),
      tty: Type.Optional(
        Type.Boolean({
          description:
            "Allocate a real terminal (PTY) instead of writable pipes.",
        }),
      ),
      ...(scratch &&
        files !== undefined && {
          scratchInputs: Type.Optional(ScratchPaths),
          scratchOutput: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 240,
              description:
                "Save successful foreground stdout (UTF-8, up to 8 KiB) to a new /tmp/harmony/ file in Pi. To retain a test file, emit it on stdout. Requires review.",
            }),
          ),
        }),
      waitMs: wait,
      background: Type.Optional(
        Type.Boolean({
          description:
            "Return the session ID immediately after starting, without waiting for output. The lifetime limit still applies.",
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 600000,
          description:
            "Maximum process lifetime in milliseconds (default: 120000).",
        }),
      ),
    }),
    async execute(id, params, signal, _onUpdate, ctx) {
      bytes(params.command, 8192, "command");
      if (!ctx.hasUI)
        throw new Error(
          "Terminal action requires operator approval in an interactive Pi session.",
        );
      const cwd = resolve(ctx.cwd, params.workdir ?? ".");
      if (!contained(root, cwd))
        throw new Error(
          "Working directory must be accessible inside the opted-in workspace without symlinks.",
        );
      if (signal?.aborted)
        throw new DOMException("Terminal command cancelled.", "AbortError");
      const scopeEpoch = epoch;
      const destination = physicalDestination(ctx.model);
      if (!destination)
        throw new Error(
          "Terminal requires a verified physical model recipient.",
        );
      const checkScope = scoped(ctx, destination, scopeEpoch, signal);
      const requested = params.scratchInputs;
      const output = params.scratchOutput;
      if (
        output !== undefined &&
        (typeof output !== "string" ||
          !scratch ||
          files === undefined ||
          params.tty ||
          params.background ||
          (params.timeoutMs ?? CAPTURE_TIMEOUT) > CAPTURE_TIMEOUT)
      ) {
        throw new Error(
          "Saving stdout requires isolated foreground pipes and a timeout of at most ten seconds.",
        );
      }
      const timeout =
        params.timeoutMs ?? (output === undefined ? 120_000 : CAPTURE_TIMEOUT);
      if (requested !== undefined && !Value.Check(ScratchPaths, requested))
        throw new Error("Invalid scratch input selection.");
      if (requested?.length && (!scratch || files === undefined)) {
        throw new Error(
          "Scratch imports require the isolated Terminal in the primary Pi session.",
        );
      }
      let captured = requested?.length
        ? await scratch?.select(ctx, requested)
        : undefined;
      const assertImports = captured?.assertCurrent;
      const sink =
        typeof output === "string"
          ? await scratch?.reserveOutput(ctx, output)
          : undefined;
      const imports = captured?.items.map((item) => ({
        path: item.path,
        bytes: Buffer.byteLength(item.text),
        sha256: createHash("sha256").update(item.text).digest("hex"),
      }));
      let dispatched = false;
      const assertCurrent = () => {
        checkScope();
        if (!dispatched) {
          assertImports?.();
          sink?.assertCurrent();
        }
      };
      assertCurrent();
      if (
        client &&
        !client.isClosed &&
        (!owner || !sameDestination(owner, destination))
      ) {
        if (
          parked &&
          jobs?.hasPending() &&
          sameDestination(destination, parked) &&
          process.env.HARMONY_PERMISSION_RULES === clientPolicy
        ) {
          throw new Error(RESERVED_OUTPUT);
        }
        await retire(ctx, false);
        throw new Error(
          "The previous terminal belonged to another model. Request a new command.",
        );
      }
      if (!compatible) {
        const caps = await request("capabilities", ctx.cwd, signal);
        if (scopeEpoch !== epoch)
          throw new Error("Terminal workspace view changed.");
        if (
          !supportsTerminalReview(caps, files !== undefined) ||
          !supportsTerminalJobs(caps)
        ) {
          throw new Error(
            "Harmony binary does not support this terminal profile and review protocol. Set HARMONY_BIN to a matching build.",
          );
        }
        captureSupported = supportsStdoutCapture(caps);
        compatible = true;
      }
      if (sink && !captureSupported)
        throw new Error(
          "Terminal stdout capture requires a matching Harmony backend.",
        );
      const shell = params.shell ?? "bash";
      const previous = client;
      if (previous?.isClosed) {
        // Never start another backend while the old supervisor may still be running.
        if (!(await previous.retire()))
          throw new Error(
            "The previous Harmony terminal backend is still shutting down.",
          );
        if (scopeEpoch !== epoch || signal?.aborted)
          throw new DOMException("Terminal command cancelled.", "AbortError");
        if (client === previous) {
          client = undefined;
          jobs?.clear();
          jobs = undefined;
        }
      }
      assertCurrent();
      const policy = process.env.HARMONY_PERMISSION_RULES;
      if (client && clientPolicy !== policy) {
        await retire(ctx, false);
        throw new Error(POLICY_CHANGED);
      }
      const connection = (client ??= new TerminalClient(ctx.cwd, root, files));
      clientPolicy = policy;
      const assertPolicy = scopedPolicy(
        ctx,
        connection,
        scopeEpoch,
        policy,
        assertCurrent,
      );
      owner = destination;
      const monitor = (jobs ??= new TerminalJobs(
        connection,
        pi,
        () => ++nextJob,
        () => activeRequests === 0,
        () => process.env.HARMONY_PERMISSION_RULES === policy,
        () =>
          client === connection && scopeEpoch === epoch
            ? retire(ctx, false)
            : Promise.resolve(),
      ));
      const waitMs = params.background
        ? 0
        : (params.waitMs ?? toolPreferences(ctx).terminal.foreground_wait_ms);
      const preview = await (async () => {
        try {
          return await connection.prepareReviewed(
            {
              command: params.command,
              shell,
              workdir: relative(root, cwd) || ".",
              tty: params.tty,
              wait_ms: Math.min(waitMs, WAIT_SLICE_MS),
              timeout_ms: timeout,
              ...(sink && { capture_stdout: true }),
              ...(captured && { scratch_inputs: captured.items }),
            },
            {
              cwd,
              command: params.command,
              shell,
              tty: params.tty ?? false,
              timeout_ms: timeout,
              isolatedFiles: files,
              imports,
              ...(sink && { capture: true }),
            },
            assertPolicy,
            signal,
          );
        } finally {
          captured = undefined; // Never keep the input bytes across the operator's review.
        }
      })();
      const ticket = { ticket: preview.ticket };
      const authority: ReviewAuthority = preview.isolation
        ? async (review) => {
            assertPolicy();
            const checked = await connection.request(
              "terminal.check_prepared",
              ticket,
              review,
            );
            if (!Value.Check(TicketChecked, checked))
              throw new Error(
                "The backend did not verify the prepared command.",
              );
            assertPolicy();
          }
        : { action: "terminal.exec", resources: [preview.command] };
      try {
        if (
          preview.isolation &&
          preview.review_required === false &&
          permissiveWorkspace(ctx, root, "terminal")
        ) {
          if (typeof authority !== "function")
            throw new Error("Terminal isolation could not be verified.");
          await authority(signal ?? ctx.signal ?? AbortSignal.timeout(5000));
          if (!permissiveWorkspace(ctx, root, "terminal"))
            throw new Error(
              "Terminal approval mode changed. Request the command again.",
            );
        } else
          await ask(
            ctx,
            "Allow this local command?",
            [
              `Directory: ${quoted(preview.cwd)}`,
              `Output recipient: ${quoted(recipientLabel(destination))}`,
              ...(preview.isolation
                ? [
                    "Isolation: read-only copies, private /tmp, no host network or home",
                    ...(preview.isolation.scratch
                      ? [
                          "Scratch: /tmp/harmony (writable, discarded on exit)",
                          "Private /tmp uses memory and can fill up (32 MiB total).",
                        ]
                      : []),
                    ...(preview.isolation.imports ?? []).map(
                      (file) =>
                        "Scratch input (read-only): " +
                        quoted("/tmp/harmony/inputs/" + file.path) +
                        " (" +
                        file.bytes +
                        " bytes)",
                    ),
                    ...preview.isolation.files.map(
                      (file) => `Exposed file: ${quoted(file)}`,
                    ),
                    ...(preview.isolation.files.length === 0
                      ? ["No workspace files exposed"]
                      : []),
                  ]
                : ["Trusted mode: command has normal user access."]),
              `Shell: /bin/${preview.shell}`,
              `Mode: ${preview.tty ? "PTY" : "pipes"}`,
              `Maximum lifetime: ${preview.timeout_ms} ms`,
              ...(sink && typeof output === "string"
                ? [
                    "Save successful stdout to new scratch file: " +
                      quoted(output),
                    "Capture waits for completion; no stderr, overwrite or project write.",
                  ]
                : []),
              sink
                ? "Wait for command completion"
                : waitMs === 0
                  ? "Start in background"
                  : `Wait up to ${waitMs} ms before continuing in background`,
              `Command (quoted): ${quoted(preview.command)}`,
            ].join("\n"),
            authority,
            signal,
          );
        assertPolicy();
        const until = performance.now() + waitMs;
        const started = parseTerminalResult(
          await connection.request(
            "terminal.exec_prepared",
            ticket,
            signal,
            assertPolicy,
          ),
          0,
        );
        dispatched = true;
        const session = ctx.sessionManager;
        const sessionId = session.getSessionId();
        const authorized = (): boolean =>
          scopeEpoch === epoch &&
          client === connection &&
          !connection.isClosed &&
          ctx.sessionManager === session &&
          session.getSessionId() === sessionId &&
          (sameDestination(ctx.model, destination) ||
            (parked !== undefined && sameDestination(ctx.model, parked))) &&
          process.env.HARMONY_PERMISSION_RULES === policy;
        const announce = (result: TerminalResult): number | undefined => {
          const job = monitor.track(
            result,
            ctx,
            preview.timeout_ms,
            authorized,
          );
          if (
            job !== undefined &&
            harnessPreferences(ctx).announce_terminal_job_start
          )
            notifyOperator(
              ctx.ui,
              `Harmony Terminal #${job} is running. Stop: /harmony terminal stop ${job}`,
              "info",
            );
          return job;
        };
        let result = started;
        try {
          if (sink && typeof output === "string") {
            const artifact = await collectScratchArtifact(
              connection,
              started,
              output,
              sink.save,
              preview.timeout_ms,
              assertPolicy,
              signal,
            );
            result = artifact.result;
            return transientTerminal(
              ctx,
              EXEC,
              id,
              destination,
              result,
              announce(result),
              artifact.receipt,
            );
          }
          result = await connection.collect(
            started,
            until,
            assertPolicy,
            signal,
          );
          assertPolicy();
        } catch (error) {
          // An interrupted wait is not process cancellation. Retain the operator's stop control.
          if (authorized() && (signal?.aborted || ctx.signal?.aborted))
            announce(result);
          throw error;
        }
        return transientTerminal(
          ctx,
          EXEC,
          id,
          destination,
          result,
          announce(result),
        );
      } finally {
        await connection
          .request("terminal.discard_prepared", ticket)
          .catch(() => {});
      }
    },
  });

  async function activeTerminal(ctx: ExtensionContext, signal?: AbortSignal) {
    const connection = client;
    const scopeEpoch = epoch;
    if (!connection || connection.isClosed)
      throw new Error(
        "No active Harmony terminal connection in this Pi branch. Previous session IDs cannot be resumed.",
      );
    const destination = physicalDestination(ctx.model);
    if (!destination || !owner || !sameDestination(owner, destination)) {
      if (
        destination &&
        parked &&
        sameDestination(destination, parked) &&
        process.env.HARMONY_PERMISSION_RULES === clientPolicy
      ) {
        throw new Error(RESERVED_OUTPUT);
      }
      await retire(ctx, false);
      throw new Error("This terminal belongs to a different model recipient.");
    }
    const assertCurrent = scoped(ctx, destination, scopeEpoch, signal);
    const policy = clientPolicy;
    const assertPolicy = scopedPolicy(
      ctx,
      connection,
      scopeEpoch,
      policy,
      assertCurrent,
    );
    assertPolicy();
    return { connection, destination, assertPolicy };
  }

  const status = trackedTool({
    name: TERMINAL_STATUS_TOOL,
    label: "Harmony Terminal Status",
    description:
      "Check an existing terminal job's state, exit code or signal without consuming output, sending input or cancelling it. One status check can be grouped with other read-only workspace queries.",
    parameters: Type.Object(
      {
        sessionId: Type.String({ minLength: 1, maxLength: 128 }),
      },
      { additionalProperties: false },
    ),
    async execute(id, { sessionId }, signal, _onUpdate, ctx) {
      const { connection, destination, assertPolicy } = await activeTerminal(
        ctx,
        signal,
      );
      assertPolicy();
      const result = parseTerminalStatus(
        await connection.request(
          "terminal.status",
          { session_id: sessionId },
          signal,
          assertPolicy,
        ),
        sessionId,
      );
      assertPolicy();
      return transientTerminal(
        ctx,
        TERMINAL_STATUS_TOOL,
        id,
        destination,
        result,
      );
    },
  });

  const input = trackedTool({
    name: INPUT,
    label: "Harmony Terminal Input",
    executionMode: "sequential",
    description:
      "Interact with a running Harmony command. Use harmony_terminal_status for a state-only check. Omit chars here to collect output; send chars (including newline when needed), close pipe input with eof, or stop it with cancel. Poll again if more_output is true. If bytes_accepted is nonzero, do not resend those bytes even while pending.",
    parameters: Type.Object({
      sessionId: Type.String({ minLength: 1, maxLength: 128 }),
      chars: Type.Optional(Type.String({ maxLength: 4096 })),
      action: Type.Optional(
        Type.Union([
          Type.Literal("send"),
          Type.Literal("eof"),
          Type.Literal("cancel"),
        ]),
      ),
      waitMs: wait,
    }),
    async execute(id, params, signal, _onUpdate, ctx) {
      const { connection, destination, assertPolicy } = await activeTerminal(
        ctx,
        signal,
      );
      assertPolicy();
      const chars = params.chars ?? "";
      bytes(chars, 4096, "chars");
      if (chars && params.action && params.action !== "send")
        throw new Error("Input cannot be combined with EOF or cancel.");
      if (signal?.aborted)
        throw new DOMException("Terminal input cancelled.", "AbortError");
      if (
        (chars || params.action === "eof") &&
        !(
          files !== undefined &&
          permissiveWorkspace(ctx, root, "terminal") &&
          (await automaticReview(
            ctx,
            "terminal.input",
            [params.sessionId],
            signal,
          ))
        )
      ) {
        await ask(
          ctx,
          "Allow this terminal input?",
          `Session: ${quoted(params.sessionId)}\n${chars ? quoted(chars) : "Close stdin (EOF)"}`,
          { action: "terminal.input", resources: [params.sessionId] },
          signal,
        );
      }
      assertPolicy();
      const waitMs = params.waitMs ?? 100;
      const until = performance.now() + waitMs;
      const page = parseTerminalResult(
        await connection.request(
          "terminal.write_stdin",
          {
            session_id: params.sessionId,
            chars,
            action: params.action,
            wait_ms: Math.min(waitMs, WAIT_SLICE_MS),
          },
          signal,
          assertPolicy,
        ),
        Buffer.byteLength(chars, "utf8"),
        params.sessionId,
      );
      const result =
        !chars && (!params.action || params.action === "send")
          ? await connection.collect(page, until, assertPolicy, signal)
          : page;
      assertPolicy();
      return transientTerminal(ctx, INPUT, id, destination, result);
    },
  });
  const routes: CommandRoute[] = [
    {
      group: "terminal",
      action: "stop",
      description: "Stop a background terminal job, or open the job selector.",
      argument: {
        usage: "[job number]",
        valid: positiveId,
        acceptsPrefix: positiveId,
        choices: () => jobs?.stopChoices() ?? [],
      },
      async run(ctx, job) {
        if (jobs) await jobs.stop(job, ctx);
        else
          notifyOperator(
            ctx.ui,
            "No active Harmony terminal jobs in this session.",
            "info",
          );
      },
    },
  ];
  return {
    retire,
    onModelSelect,
    exec,
    input,
    status,
    routes,
    activeJobs: (ctx: ExtensionContext) => jobs?.summary(ctx),
  };
}
