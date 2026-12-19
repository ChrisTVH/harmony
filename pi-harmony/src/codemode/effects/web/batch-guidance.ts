import { codeModeEnabled } from "../../policy.ts";

export const WEB_BATCH_GUIDANCE =
  "For two or three independent public searches or fetches, use one standalone harmony_execute call with a fixed web array in its first-line // @options: JSON and return await webResults(). Do not emit sibling top-level web calls. Codex search and redirect hops still require direct review.";

export function webBatchGuidance(): string {
  return codeModeEnabled() && process.env.HARMONY_CODEMODE_WEB === "1"
    ? WEB_BATCH_GUIDANCE
    : "";
}
