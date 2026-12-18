import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harmonyResultRenderer } from "../../src/tui/renderers/tool-results.ts";

export function registerHarmonyResultRenderers(pi: ExtensionAPI): void {
	pi.registerToolRenderer((name, next) => {
		const previous = next();
		if (previous?.renderResult) return previous;
		const renderResult = harmonyResultRenderer(name);
		return renderResult ? { ...previous, renderResult } : previous;
	});
}
