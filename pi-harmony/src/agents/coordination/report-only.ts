import {
  verifiedSecondaryFor,
  type Message,
  type VerifiedSecondaryProvider,
} from "../delegation/provider.ts";
import type { Endpoint } from "../delegation/config.ts";
import { patchSyntaxInputLimit } from "../../patch/syntax-receipt.ts";

export const askReportOnly = verifiedSecondaryFor("pyramidal-report");

export interface ReportPatchSyntax {
  verify(signal: AbortSignal): Promise<boolean>;
  check(patchText: string, signal: AbortSignal): Promise<object>;
}

/** A single verified report, optionally preceded by one bounded grammar check. */
export async function runReportOnly(
  endpoint: Endpoint,
  messages: Message[],
  active: AbortSignal,
  provider: VerifiedSecondaryProvider,
  patchSyntax?: ReportPatchSyntax,
): Promise<string> {
  const verify = async () => {
    active.throwIfAborted();
    if (patchSyntax && !(await patchSyntax.verify(active)))
      throw new DOMException(
        "Report-only Patch Syntax was revoked.",
        "AbortError",
      );
    active.throwIfAborted();
  };
  await verify();
  const first = await provider(endpoint, messages, active, {
    read: false,
    question: false,
    ...(patchSyntax ? { patchSyntax: true as const } : {}),
  });
  active.throwIfAborted();
  if (first.kind === "answer") {
    if (patchSyntax) await verify();
    return first.text;
  }
  if (
    !patchSyntax ||
    (first.kind !== "patch-syntax" && first.kind !== "patch-syntax-limit")
  ) {
    throw new Error("The report-only agent requested an unavailable tool.");
  }
  await verify();
  const receipt =
    first.kind === "patch-syntax-limit"
      ? patchSyntaxInputLimit()
      : await patchSyntax.check(first.patchText, active);
  await verify();
  const final = await provider(
    endpoint,
    [
      ...messages,
      { role: "assistant", content: null, tool_calls: [first.call] },
      {
        role: "tool",
        tool_call_id: first.call.id,
        content: JSON.stringify(receipt),
      },
    ],
    active,
    { read: false, question: false },
  );
  await verify();
  if (final.kind !== "answer")
    throw new Error("The agent must return a report after checking syntax.");
  return final.text;
}
