import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { checkpointNotice } from "../checkpoints/checkpoint.ts";
import { executeScript } from "../runtime.ts";
import type { ScriptSource } from "../source.ts";
import { runLexicalCell } from "./lexical-runtime.ts";
import { openLexicalCell } from "./lexical-store.ts";
import { openReplCell } from "./repl.ts";

export async function runReplTool(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  rules: string | undefined,
  source: ScriptSource,
  check: () => void,
  turn: AbortSignal,
  replEnabled: boolean,
): Promise<Awaited<ReturnType<typeof executeScript>>> {
  const checkCell = (): void => {
    turn.throwIfAborted();
    check();
    if (!replEnabled || process.env.HARMONY_CODEMODE_REPL !== "1")
      throw new Error("Code Mode REPL is not enabled.");
  };
  if (source.repl === "lexical") {
    const cell = await openLexicalCell(pi, ctx, rules, checkCell);
    const result = await runLexicalCell(source, cell.snapshot, turn);
    checkCell();
    if (!result.ok)
      return {
        content: [
          {
            type: "text",
            text:
              "Lexical REPL cell failed: " +
              result.reason +
              ". Previous checkpoint unchanged.",
          },
        ],
        details: {},
        isError: true,
      };
    const checkpoint = await cell.save(result.snapshot);
    if (checkpoint === "unconfirmed" || checkpoint === "withheld") {
      return {
        content: [{ type: "text", text: checkpointNotice(checkpoint) }],
        details: { checkpoint },
        isError: true,
      };
    }
    return {
      content: [
        { type: "text", text: result.output || "[Cell checkpoint saved.]" },
      ],
      details: {},
    };
  }
  const repl = await openReplCell(pi, ctx, rules, checkCell);
  const result = await executeScript({
    source,
    repl,
    tools: [],
    signal: turn,
    async call() {
      throw new Error("REPL data cells cannot call tools.");
    },
  });
  if (result.details.checkpoint === undefined) checkCell();
  return result;
}
