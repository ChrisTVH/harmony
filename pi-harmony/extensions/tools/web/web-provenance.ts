import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { annotateWebContext } from "../../../src/web/shared/provenance.ts";

export default function (pi: ExtensionAPI): void {
  // Runs on resumed sessions even if new network tool calls are disabled.
  // This labels evidence; it does not change tool permissions.
  pi.on("context", (event) => {
    const messages = annotateWebContext(event.messages);
    if (messages) return { messages };
  });
}
