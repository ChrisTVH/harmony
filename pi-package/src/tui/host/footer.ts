import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { formatFooterStats } from "../components/footer-colors.ts";

const PROBE = "harmony.internal.footer-layout";

/** Pi's header, chat, editor and footer containers are top-level TUI children. */
function nativeFooter(tui: TUI): Component | undefined {
	const matches: Component[] = [];
	for (const container of tui.children) {
		if (!("children" in container) || !Array.isArray(container.children)) continue;
		for (const child of container.children as Component[]) {
			if ("setSession" in child && typeof child.setSession === "function" &&
				"setAutoCompactEnabled" in child && typeof child.setAutoCompactEnabled === "function") {
				matches.push(child);
			}
		}
	}
	return matches.length === 1 ? matches[0] : undefined;
}

export function installColoredFooter(ui: ExtensionUIContext): void {
	let base: Component | undefined;
	// The footer factory runs after Pi removes the original footer. Borrow the
	// TUI via a synchronous, empty widget factory before replacing anything.
	ui.setWidget(PROBE, tui => {
		base = nativeFooter(tui);
		return { render: () => [], invalidate() {} };
	}, { placement: "belowEditor" });
	ui.setWidget(PROBE, undefined);
	if (!base) return; // Keep native or third-party footers on unknown layouts.
	const footer = base;
	ui.setFooter((_tui, theme) => ({
		render: width => footer.render(Math.max(width, 160)).flatMap((line, index) =>
			index === 1 ? formatFooterStats(line, width, theme) :
				[truncateToWidth(line, width, theme.fg("dim", "..."))]),
		invalidate: () => footer.invalidate(),
	}));
}
