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
import { automaticReview, checkPolicy } from "../permissions/policy.ts";
import {
  MAX_NETWORK_ORIGINS,
  supportsTerminalNetwork,
  terminalNetworkOrigins,
} from "./network.ts";
import { saveStanding, useStanding } from "../permissions/operator.ts";
import { supportsTerminalSavedReview, terminalGrant } from "./grants.ts";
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
  terminalProjectFiles,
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
  remember?: string,
): Promise<"once" | "remember"> {
  if (!ctx.hasUI)
    throw new Error(
      "Terminal action requires operator approval in an interactive Pi session.",
    );
  const decision = await directReview(TERMINAL_REVIEW_INTERRUPTED)(
    ctx,
    title,
    message,
    "Allow exactly this action",
    signal,
    scope,
    remember,
  );
  if (!decision) {
    throw approvalEnded(
      signal,
      ctx,
      TERMINAL_DECLINED,
      TERMINAL_REVIEW_INTERRUPTED,
    );
  }
  return decision;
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
  let compatibleScope: string | undefined;
  let captureSupported = false;
  let savedReviewSupported = false;
  let networkSupported = false;
  let clientScope: string | undefined;
  let clientPolicy: string | undefined;
  let owner: Destination | undefined;
  let parked: Destination | undefined;
  let epoch = 0;
  let nextJob = 0;
  let activeRequests = 0;
  const outputScopes = new Map<
    string,
    {
      until: number;
      network: boolean;
      check(ctx: ExtensionContext, signal?: AbortSignal): Promise<void>;
    }
  >();

  function profile(ctx: ExtensionContext) {
    const toolchain =
      files !== undefined &&
      process.env.HARMONY_TERMINAL_PROJECT_PREFERENCES === "1" &&
      toolPreferences(ctx).terminal.system_toolchain === true &&
      permissiveWorkspace(ctx, root, "terminal")
        ? ("system" as const)
        : undefined;
    const projectFiles = toolchain
      ? terminalProjectFiles(ctx, root)
      : undefined;
    const approved = projectFiles ? [...projectFiles] : files;
    return {
      toolchain,
      files: approved,
      key: JSON.stringify([toolchain, approved, process.env.HARMONY_BIN]),
    };
  }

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
    outputScopes.clear();
    owner = undefined;
    parked = undefined;
    jobs?.clear();
    jobs = undefined;
    terminalDelivery.clear(ctx);
    compatibleScope = undefined;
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
    selected: string,
  ): () => void {
    return () => {
      if (profile(ctx).key !== selected) {
        if (scopeEpoch === epoch && client === connection)
          void retire(ctx, false);
        throw new Error(
          "The Terminal isolation scope changed. Request the command again.",
        );
      }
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
        : "Run a command in an isolated Linux shell with a read-only snapshot of selected files, private temporary storage and no direct host network. Availability of system tools depends on the approved project profile.") +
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
      requiresNetwork: Type.Optional(
        Type.Boolean({
          description:
            "Required in the isolated system toolchain. False runs offline. True requests network access for this command only; list the exact public HTTP(S) origins it needs.",
        }),
      ),
      networkOrigins: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 261 }), {
          minItems: 1,
          maxItems: MAX_NETWORK_ORIGINS,
          uniqueItems: true,
          description:
            "Exact public origins, e.g. https://registry.npmjs.org. No paths, credentials, wildcards or explicit ports. Use the command-local $HARMONY_REGISTRY_URL for public GET/HEAD requests through the broker; there are no direct sockets. The operator approves the command and these destinations together for one execution.",
        }),
      ),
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
      const selected = profile(ctx);
      if (client && clientScope !== selected.key) {
        const previous = client;
        await retire(ctx, false);
        if (
          !previous.isClosed ||
          client !== previous ||
          !(await previous.retire())
        )
          throw new Error(
            "The previous Harmony terminal backend is still shutting down.",
          );
        if (client === previous) client = undefined;
        if (profile(ctx).key !== selected.key)
          throw new Error(
            "The Terminal isolation scope changed. Request the command again.",
          );
      }
      const scopeEpoch = epoch;
      const origins = terminalNetworkOrigins(
        selected.toolchain === "system",
        params.requiresNetwork,
        params.networkOrigins,
      );
      if (
        origins &&
        (params.tty ||
          params.background ||
          params.waitMs === 0 ||
          params.scratchInputs !== undefined ||
          params.scratchOutput !== undefined)
      )
        throw new Error(
          "Network commands require foreground pipes without scratch imports or stdout capture.",
        );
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
          selected.files === undefined ||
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
      if (requested?.length && (!scratch || selected.files === undefined)) {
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
      if (compatibleScope !== selected.key) {
        const caps = await request("capabilities", ctx.cwd, signal);
        if (scopeEpoch !== epoch)
          throw new Error("Terminal workspace view changed.");
        if (
          !supportsTerminalReview(
            caps,
            selected.files !== undefined,
            selected.toolchain,
          ) ||
          !supportsTerminalJobs(caps)
        ) {
          throw new Error(
            "Harmony binary does not support this terminal profile and review protocol. Set HARMONY_BIN to a matching build.",
          );
        }
        captureSupported = supportsStdoutCapture(caps);
        savedReviewSupported = supportsTerminalSavedReview(caps);
        networkSupported = supportsTerminalNetwork(caps);
        compatibleScope = selected.key;
      }
      if (origins && !networkSupported)
        throw new Error(
          "This backend does not support reviewed network commands. No command was started.",
        );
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
          outputScopes.clear();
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
      const connection = (client ??= new TerminalClient(
        ctx.cwd,
        root,
        selected.files,
        undefined,
        selected.toolchain,
      ));
      clientScope = selected.key;
      clientPolicy = policy;
      const assertPolicy = scopedPolicy(
        ctx,
        connection,
        scopeEpoch,
        policy,
        assertCurrent,
        selected.key,
      );
      owner = destination;
      const monitor = (jobs ??= new TerminalJobs(
        connection,
        pi,
        () => ++nextJob,
        () => activeRequests === 0,
        () =>
          process.env.HARMONY_PERMISSION_RULES === policy &&
          profile(ctx).key === selected.key,
        () =>
          client === connection && scopeEpoch === epoch
            ? retire(ctx, false)
            : Promise.resolve(),
      ));
      const waitMs = params.background
        ? 0
        : (params.waitMs ?? toolPreferences(ctx).terminal.foreground_wait_ms);
      if (origins && waitMs === 0)
        throw new Error("Network commands require a positive foreground wait.");
      const prepare = async (
        inputs: readonly { path: string; text: string }[] | undefined,
      ) => {
        const imports = inputs?.map((item) => ({
          path: item.path,
          bytes: Buffer.byteLength(item.text),
          sha256: createHash("sha256").update(item.text).digest("hex"),
        }));
        return await connection.prepareReviewed(
          {
            command: params.command,
            shell,
            workdir: relative(root, cwd) || ".",
            tty: params.tty,
            wait_ms: Math.min(waitMs, WAIT_SLICE_MS),
            timeout_ms: timeout,
            ...(sink && { capture_stdout: true }),
            ...(inputs?.length && { scratch_inputs: inputs }),
            ...(origins && { network_origins: origins }),
          },
          {
            cwd,
            command: params.command,
            shell,
            tty: params.tty ?? false,
            timeout_ms: timeout,
            isolatedFiles: selected.files,
            toolchain: selected.toolchain,
            networkOrigins: origins,
            imports,
            ...(sink && { capture: true }),
          },
          assertPolicy,
          signal,
        );
      };
      const preview = await (async () => {
        try {
          return await prepare(captured?.items);
        } finally {
          captured = undefined; // Never keep the input bytes across the operator's review.
        }
      })();
      const ticket = { ticket: preview.ticket };
      const checkPrepared = async (review: AbortSignal, noFresh = false) => {
        assertPolicy();
        const checked = await connection.request(
          "terminal.check_prepared",
          noFresh ? { ...ticket, require_no_fresh_review: true } : ticket,
          review,
        );
        if (!Value.Check(TicketChecked, checked))
          throw new Error("The backend did not verify the prepared command.");
        assertPolicy();
      };
      const checkNetwork = async (
        current: ExtensionContext,
        active?: AbortSignal,
      ) => {
        if (!origins) return;
        for (const origin of origins) {
          active?.throwIfAborted();
          if (
            (await checkPolicy(current, "web.fetch", [origin], active)) ===
            "deny"
          )
            throw new Error(
              "The local policy does not permit this Terminal network origin.",
            );
        }
        active?.throwIfAborted();
      };
      const authority: ReviewAuthority = preview.isolation
        ? async (active) => {
            await checkPrepared(active);
            await checkNetwork(ctx, active);
            assertPolicy();
          }
        : { action: "terminal.exec", resources: [preview.command] };
      const currentGrant = () =>
        (!origins &&
          selected.toolchain &&
          savedReviewSupported &&
          permissiveWorkspace(ctx, root, "terminal") &&
          profile(ctx).key === selected.key &&
          terminalGrant({
            project: root,
            backend: process.env.HARMONY_BIN,
            rules: policy,
            destination,
            review: preview,
            foreground: !params.background && waitMs !== 0,
            waitMs,
          })) ||
        undefined;
      const grant = currentGrant();
      const saved = !origins && useStanding(ctx, "terminal_exec", grant);
      let remember = false;
      try {
        if (
          preview.isolation &&
          !selected.toolchain &&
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
        } else if (saved) {
          await checkPrepared(
            signal ?? ctx.signal ?? AbortSignal.timeout(5000),
            true,
          );
        } else
          remember =
            (await ask(
              ctx,
              origins
                ? "Allow network access for this command once?"
                : "Allow this local command?",
              [
                `Directory: ${quoted(preview.cwd)}`,
                `Output recipient: ${quoted(recipientLabel(destination))}`,
                ...(origins
                  ? [
                      `Command (quoted): ${quoted(preview.command)}`,
                      "Allowed origins for this command and its subprocesses (brokered GET/HEAD only; no direct sockets):",
                      ...origins.map((origin) => quoted(origin)),
                      "The command may send exposed project data to these destinations. HTTP is not encrypted. This approval cannot be saved.",
                    ]
                  : []),
                ...(preview.isolation
                  ? [
                      "Isolation: read-only copies, private /tmp, no direct host network or home",
                      ...(selected.toolchain
                        ? [
                            "Toolchain: read-only system programs. Writes are limited to private temporary storage.",
                            ...(preview.isolation.home_tools &&
                            Object.keys(preview.isolation.home_tools).length > 0
                              ? [
                                  "User tools (read-only): " +
                                    Object.keys(preview.isolation.home_tools)
                                      .sort()
                                      .join(", "),
                                ]
                              : []),
                          ]
                        : []),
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
                ...(!origins
                  ? [`Command (quoted): ${quoted(preview.command)}`]
                  : []),
                ...(grant
                  ? [
                      `Saved scope ID: ${grant.key.slice(0, 12)} (fingerprint only; no command text is saved)`,
                    ]
                  : []),
              ].join("\n"),
              authority,
              signal,
              grant ? "Save this exact command for the project" : undefined,
            )) === "remember";
        if (origins) {
          const active = signal ?? ctx.signal ?? AbortSignal.timeout(5000);
          await checkPrepared(active);
          await checkNetwork(ctx, active);
          assertPolicy();
        }
        const assertDispatch = () => {
          assertPolicy();
          if (
            (saved || remember) &&
            (!grant ||
              currentGrant()?.key !== grant.key ||
              (saved && !useStanding(ctx, "terminal_exec", grant)))
          )
            throw new Error(
              "The saved Terminal scope changed. Request a fresh review.",
            );
        };
        assertDispatch();
        const until = performance.now() + waitMs;
        const started = parseTerminalResult(
          await connection.request(
            "terminal.exec_prepared",
            origins
              ? { ...ticket, allow_network_once: true }
              : saved || remember
                ? { ...ticket, require_no_fresh_review: true }
                : ticket,
            signal,
            assertDispatch,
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
          process.env.HARMONY_PERMISSION_RULES === policy &&
          profile(ctx).key === selected.key;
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
        let checkDelivery: (() => Promise<void>) | undefined;
        if (selected.toolchain) {
          const check = async (
            current: ExtensionContext,
            active?: AbortSignal,
          ) => {
            active?.throwIfAborted();
            await checkNetwork(current, active);
            if (
              !authorized() ||
              current.sessionManager !== session ||
              !sameDestination(current.model, destination) ||
              (saved &&
                (!grant ||
                  currentGrant()?.key !== grant.key ||
                  !useStanding(current, "terminal_exec", grant)))
            )
              throw new Error("The Terminal output scope changed.");
            active?.throwIfAborted();
          };
          const now = performance.now();
          for (const [key, scope] of outputScopes)
            if (scope.until <= now) outputScopes.delete(key);
          // An evicted result loses access; it never falls back to generic session authority.
          if (outputScopes.size >= 384) {
            const oldest = outputScopes.keys().next();
            if (!oldest.done) outputScopes.delete(oldest.value);
          }
          outputScopes.set(started.session_id, {
            until: now + timeout + 60_000,
            network: origins !== undefined,
            check,
          });
          checkDelivery = () => check(ctx, ctx.signal);
        }
        let result = started;
        try {
          assertPolicy();
          if (
            remember &&
            grant &&
            currentGrant()?.key === grant.key &&
            !signal?.aborted
          )
            saveStanding(ctx, "terminal_exec", grant);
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
              checkDelivery,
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
          undefined,
          checkDelivery,
        );
      } finally {
        await connection
          .request("terminal.discard_prepared", ticket)
          .catch(() => {});
      }
    },
  });

  async function activeTerminal(
    ctx: ExtensionContext,
    requestedId: string,
    signal?: AbortSignal,
    stopping = false,
  ) {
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
    const selected = clientScope;
    if (selected === undefined)
      throw new Error("No active Terminal isolation scope.");
    const assertPolicy = scopedPolicy(
      ctx,
      connection,
      scopeEpoch,
      policy,
      assertCurrent,
      selected,
    );
    assertPolicy();
    const session = ctx.sessionManager;
    const sessionId = session.getSessionId();
    const checkDelivery = profile(ctx).toolchain
      ? async () => {
          if (
            scopeEpoch !== epoch ||
            client !== connection ||
            connection.isClosed ||
            ctx.sessionManager !== session ||
            session.getSessionId() !== sessionId ||
            !sameDestination(ctx.model, destination) ||
            profile(ctx).key !== selected ||
            process.env.HARMONY_PERMISSION_RULES !== policy
          )
            throw new Error("The Terminal output scope changed.");
          const origin = outputScopes.get(requestedId);
          if (!origin || origin.until <= performance.now())
            throw new Error("The Terminal output scope expired.");
          await origin.check(ctx, signal ?? ctx.signal);
        }
      : undefined;
    if (!stopping) await checkDelivery?.();
    return { connection, destination, assertPolicy, checkDelivery };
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
      const { connection, destination, assertPolicy, checkDelivery } =
        await activeTerminal(ctx, sessionId, signal);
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
        undefined,
        undefined,
        checkDelivery,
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
      const { connection, destination, assertPolicy, checkDelivery } =
        await activeTerminal(
          ctx,
          params.sessionId,
          signal,
          params.action === "cancel",
        );
      assertPolicy();
      const chars = params.chars ?? "";
      bytes(chars, 4096, "chars");
      if (chars && outputScopes.get(params.sessionId)?.network)
        throw new Error(
          "A network-approved command cannot accept additional input.",
        );
      if (chars && params.action && params.action !== "send")
        throw new Error("Input cannot be combined with EOF or cancel.");
      if (signal?.aborted)
        throw new DOMException("Terminal input cancelled.", "AbortError");
      if (
        (chars || params.action === "eof") &&
        !(
          files !== undefined &&
          !profile(ctx).toolchain &&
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
      return transientTerminal(
        ctx,
        INPUT,
        id,
        destination,
        result,
        undefined,
        undefined,
        checkDelivery,
      );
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
