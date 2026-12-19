import type {
  AgentToolResult,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  CodemodeSandbox,
  type CodemodeTool,
} from "@earendil-works/pi-codemode";
import {
  discover,
  DISCOVERY_GLOBALS,
} from "@earendil-works/pi-codemode/discovery";
import { checkpointNotice } from "./checkpoints/checkpoint.ts";
import type { ReplCell } from "./repl/repl.ts";
import type { WebItem } from "./effects/web/mediated-web.ts";
import type { ScriptSource } from "./source.ts";

type Tool = Pick<
  ExtensionToolContext["tools"][number],
  "name" | "description" | "parameters"
>;
type Outcome = Pick<
  Awaited<ReturnType<ExtensionToolContext["executeTool"]>>,
  "result" | "isError"
>;
let workers = 0;
const waiters = new Set<() => void>();

async function reserve(
  signal: AbortSignal,
  deadline: number,
): Promise<() => void> {
  while (workers >= 2) {
    signal.throwIfAborted();
    const wait = deadline - performance.now();
    if (wait <= 0)
      throw new Error("Timed out waiting for a Harmony Code Mode worker.");
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error): void => {
        waiters.delete(next);
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        if (error) reject(error);
        else resolve();
      };
      const next = (): void => finish();
      const aborted = (): void =>
        finish(new Error("Code Mode worker wait cancelled."));
      const timer = setTimeout(
        () =>
          finish(
            new Error("Timed out waiting for a Harmony Code Mode worker."),
          ),
        wait,
      );
      waiters.add(next);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }
  signal.throwIfAborted();
  if (performance.now() >= deadline)
    throw new Error("Timed out waiting for a Harmony Code Mode worker.");
  workers++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    workers--;
    for (const wake of [...waiters]) wake();
  };
}

interface Run {
  source: ScriptSource;
  tools: readonly Tool[];
  signal: AbortSignal;
  repl?: ReplCell;
  webEvidence?: string | readonly WebItem[];
  beforeExecute?(signal: AbortSignal): Promise<void>;
  call(name: string, args: unknown, signal: AbortSignal): Promise<Outcome>;
}

interface ScriptDetails {
  checkpoint?: "unconfirmed" | "withheld";
}

export async function executeScript(
  run: Run,
): Promise<AgentToolResult<ScriptDetails>> {
  const tools: CodemodeTool[] = run.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: { ...tool.parameters },
    async execute(args, { signal }) {
      const outcome = await run.call(tool.name, args, signal);
      const result = outcome.result;
      if (outcome.isError)
        throw new Error("Harmony denied or could not complete this operation.");
      return result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
    },
  }));
  const catalog = { tools, namespaces: [] };
  const deadline = performance.now() + run.source.timeoutMs;
  const release = await reserve(run.signal, deadline);
  let claimed = false;
  let sandbox: CodemodeSandbox | undefined;
  let result: Awaited<ReturnType<CodemodeSandbox["execute"]>>;
  try {
    if (run.beforeExecute) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0)
        throw new Error("Timed out before Code Mode could start.");
      const admission = AbortSignal.any([
        run.signal,
        AbortSignal.timeout(remaining),
      ]);
      await run.beforeExecute(admission);
      admission.throwIfAborted();
      if (performance.now() >= deadline)
        throw new Error("Timed out before Code Mode could start.");
    }
    sandbox = new CodemodeSandbox({
      tools,
      globals: [
        ...DISCOVERY_GLOBALS.map((name) => ({
          name,
          spread: true,
          execute(args: unknown) {
            return discover(catalog, name, Array.isArray(args) ? args : []);
          },
        })),
        ...(run.webEvidence === undefined
          ? []
          : [
              {
                name:
                  typeof run.webEvidence === "string"
                    ? "webResult"
                    : "webResults",
                execute: () => run.webEvidence,
              },
            ]),
      ],
      timeoutMs: Math.max(1, Math.floor(deadline - performance.now())),
      memoryLimitBytes: 256 * 1024 * 1024,
      acquireWorker() {
        claimed = true;
        return release;
      },
    });
    result = await sandbox.execute(run.source.code, {
      signal: run.signal,
      ...(run.repl ? { store: run.repl.values } : {}),
    });
  } finally {
    try {
      await sandbox?.close();
    } finally {
      if (!claimed) release();
    }
  }
  run.signal.throwIfAborted();
  if (result.ok && run.repl) {
    const checkpoint = await run.repl.save(result.storeWrites);
    if (checkpoint === "unconfirmed" || checkpoint === "withheld") {
      const notice = checkpointNotice(checkpoint);
      return {
        content: [{ type: "text", text: notice }],
        details: { checkpoint },
        isError: true,
      };
    }
  }
  const parts = result.output.flatMap((part) =>
    part.type === "text" ? [part.text] : [],
  );
  if (result.ok && result.value !== undefined) {
    parts.push(
      typeof result.value === "string"
        ? result.value
        : JSON.stringify(result.value),
    );
  }
  const full = Buffer.from(parts.join("\n"));
  const bounded = new TextDecoder().decode(
    full.subarray(0, run.source.outputBytes),
  );
  const status = result.ok
    ? "Script completed"
    : "Script failed (" + result.error.kind + ")";
  const text = [
    status,
    bounded,
    ...(full.length > run.source.outputBytes
      ? ["[Output truncated in memory.]"]
      : []),
  ].join("\n");
  return {
    content: [{ type: "text", text }],
    details: {},
    ...(result.ok ? {} : { isError: true }),
  };
}
