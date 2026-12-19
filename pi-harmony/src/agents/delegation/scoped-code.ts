import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { codeModeEnabled } from "../../codemode/policy.ts";
import { executeScript } from "../../codemode/runtime.ts";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import { SecondaryReadParameters } from "../tool-catalogue.ts";
import { SECONDARY_CODE_BYTES } from "./code-contract.ts";
import {
  SECONDARY_MCP_LIST_EVIDENCE_TOOL,
  SECONDARY_MCP_TOOL,
  SecondaryMcpListParameters,
  SecondaryMcpParameters,
  type ApprovedMcpInput,
  type ApprovedMcpListing,
} from "./mcp-contract.ts";
import {
  SECONDARY_WEB_EVIDENCE_TOOL,
  SecondaryWebEvidenceParameters,
  type ApprovedWebInput,
} from "./web-contract.ts";
import type { ReviewRead } from "./job.ts";

const MAX_INPUT_CALLS = 2;
const EXECUTION_MS = 5000;
const OUTPUT_BYTES = 2048;
const approvedRead = {
  name: "harmony_read",
  description:
    "Read only the exact file text previously approved in this child assignment.",
  parameters: SecondaryReadParameters,
};
const approvedMcpRead = {
  name: SECONDARY_MCP_TOOL,
  description:
    "Return the exact MCP text already approved and shared in this assignment, without contacting the server.",
  parameters: SecondaryMcpParameters,
};
const approvedMcpListing = {
  name: SECONDARY_MCP_LIST_EVIDENCE_TOOL,
  description:
    "Return the exact filtered MCP listing already shared for this server as JSON text. No MCP request.",
  parameters: SecondaryMcpListParameters,
};
const approvedWebRead = {
  name: SECONDARY_WEB_EVIDENCE_TOOL,
  description:
    "Read exactly the Web text already shared for this action and URL or query. No network access.",
  parameters: SecondaryWebEvidenceParameters,
};
interface ApprovedReads {
  paths: readonly string[];
  get(path: string, signal: AbortSignal): Promise<string>;
}

interface ApprovedInputs {
  files?: ApprovedReads;
  mcp?: ApprovedMcpInput;
  mcpListing?: ApprovedMcpListing;
  web?: readonly ApprovedWebInput[];
}

export function scopedSecondaryCode() {
  let reviewed = false;
  let ran = false;
  return {
    hasRun: () => ran,
    async run(
      ctx: ExtensionContext,
      recipient: string,
      code: string,
      signal: AbortSignal,
      check: (signal: AbortSignal) => Promise<void>,
      pause: ReviewRead,
      inputs?: ApprovedInputs,
    ): Promise<object> {
      if (reviewed) return { status: "code_already_requested" };
      if (
        !code.trim() ||
        Buffer.byteLength(code) > SECONDARY_CODE_BYTES ||
        /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(code) ||
        /^[ \t]*\/\/[ \t]*@options[ \t]*:/mu.test(code)
      )
        return { status: "code_invalid_source" };
      const reads = inputs?.files;
      const mcp = inputs?.mcp;
      const mcpListing = inputs?.mcpListing;
      const web = new Map(
        inputs?.web?.map((input) => [
          JSON.stringify([input.action, input.resource]),
          input,
        ]),
      );
      const permitted = new Set(reads?.paths);
      const current = async (active: AbortSignal) => {
        active.throwIfAborted();
        if (!codeModeEnabled())
          throw new Error("Secondary Code Mode is disabled.");
        await check(active);
        if (!codeModeEnabled())
          throw new Error("Secondary Code Mode is disabled.");
        active.throwIfAborted();
      };
      await current(signal);
      if (reviewed) return { status: "code_already_requested" };
      reviewed = true;
      const accepted = await pause((operator) =>
        reviewChoice(
          ctx,
          "Run this secondary Code Mode script?",
          [
            "Secondary and recipient: " + quotedField(recipient),
            "Exact JavaScript (JSON-escaped): " + quotedField(code),
            "Only these previously reviewed files are readable:",
            ...(permitted.size
              ? [...permitted].map((path) => quotedField(path))
              : ["None."]),
            "Previously shared MCP snapshot: " +
              (mcp ? quotedField(mcp.server + ":" + mcp.uri) : "None."),
            "Previously shared MCP listing: " +
              (mcpListing ? quotedField(mcpListing.server) : "None."),
            "Previously shared Web evidence:",
            ...(web.size
              ? [...web.values()].map(({ action, resource }) =>
                  quotedField(action + ": " + resource),
                )
              : ["None."]),
            "No new files, MCP requests, Web requests, network, shell, delegation, background state or continuation.",
          ].join("\n"),
          "Run this exact script",
          operator,
          current,
        ),
      );
      await current(signal);
      if (accepted !== "once") return { status: "code_not_approved" };

      const stop = new AbortController();
      const active = AbortSignal.any([signal, stop.signal]);
      let calls = 0;
      ran = true;
      const result = await executeScript({
        source: {
          code,
          timeoutMs: EXECUTION_MS,
          outputBytes: OUTPUT_BYTES,
          waitMs: EXECUTION_MS,
          background: false,
        },
        tools: [
          ...(permitted.size ? [approvedRead] : []),
          ...(mcp ? [approvedMcpRead] : []),
          ...(mcpListing ? [approvedMcpListing] : []),
          ...(web.size ? [approvedWebRead] : []),
        ],
        signal: active,
        beforeExecute: current,
        async call(name, args, callbackSignal) {
          if (++calls > MAX_INPUT_CALLS)
            throw new Error("The script input limit was reached.");
          let read: (active: AbortSignal) => Promise<string>;
          if (
            name === approvedRead.name &&
            reads &&
            Value.Check(SecondaryReadParameters, args) &&
            permitted.has(args.path)
          ) {
            const path = args.path;
            read = (signal) => reads.get(path, signal);
          } else if (
            name === approvedMcpRead.name &&
            mcp &&
            Value.Check(SecondaryMcpParameters, args) &&
            args.server === mcp.server &&
            args.uri === mcp.uri
          ) {
            // No request broker is available here: the reader only sees the approved in-memory copy.
            read = (signal) => mcp.read(signal);
          } else if (
            name === approvedMcpListing.name &&
            mcpListing &&
            Value.Check(SecondaryMcpListParameters, args) &&
            args.server === mcpListing.server
          ) {
            read = (signal) => mcpListing.read(signal);
          } else if (
            name === approvedWebRead.name &&
            Value.Check(SecondaryWebEvidenceParameters, args)
          ) {
            const input = web.get(JSON.stringify([args.action, args.resource]));
            if (!input)
              throw new Error(
                "This Web evidence is not available to the script.",
              );
            read = (signal) => input.read(signal);
          } else
            throw new Error("This snapshot is not available to the script.");
          const nested = AbortSignal.any([active, callbackSignal]);
          try {
            await current(nested);
            const text = await read(nested);
            await current(nested);
            return {
              isError: false,
              result: { content: [{ type: "text", text }], details: {} },
            };
          } catch (error) {
            // A script must not catch a scope revocation and print a
            // result from its already loaded data.
            stop.abort(error);
            throw error;
          }
        },
      });
      await current(active);
      return {
        kind: "untrusted_code_result",
        ok: result.isError !== true,
        text: result.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n"),
      };
    },
  };
}
