import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  harmonyResultRenderer,
  mcpResultRenderer,
} from "../../src/tui/renderers/tool-results.ts";

export function registerHarmonyResultRenderers(pi: ExtensionAPI): void {
  pi.registerToolRenderer((name, next) => {
    const previous = next();
    const renderResult =
      mcpResultRenderer(name, previous?.renderResult) ??
      previous?.renderResult ??
      harmonyResultRenderer(name);
    return renderResult && renderResult !== previous?.renderResult
      ? { ...previous, renderResult }
      : previous;
  });
}
