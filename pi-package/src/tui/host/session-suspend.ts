import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { TUI } from "@earendil-works/pi-tui";
import { replaceMethod } from "./presentation-binding.ts";

type Release = () => void;
type SuspendRenderer = Pick<TUI, "mode" | "stop" | "terminal">;
type SuspendHost = { renderer?: SuspendRenderer; handleCtrlZ(): void };
const installed = Symbol.for("harmony.tui.cleanSuspend");

/** Keep Pi's job control and SIGCONT handler. Only change the fullscreen
 * renderer hand-off during this synchronous native suspension action. */
export function bindCleanSuspend(prototype: SuspendHost, notice: () => string): Release | undefined {
	const previous = prototype.handleCtrlZ;
	if (typeof previous !== "function" || installed in previous) return;
	function suspend(this: SuspendHost) {
		const renderer = this.renderer;
		if (renderer?.mode !== "fullscreen") return previous.call(this);
		const stop = renderer.stop;
		const restore = replaceMethod(renderer, "stop", options => {
			stop.call(renderer, { ...options, preserveScreen: true });
			try { renderer.terminal.write(notice() + "\n"); } catch { /* Never interfere with suspension. */ }
		});
		try { previous.call(this); }
		finally { restore?.(); }
	}
	Object.defineProperty(suspend, installed, { value: true });
	return replaceMethod(prototype, "handleCtrlZ", suspend);
}

export async function installCleanSuspend(notice: () => string, entry = process.argv[1]): Promise<Release | undefined> {
	if (!entry || process.platform !== "linux") return;
	try {
		const dist = dirname(realpathSync(entry));
		const pkg = JSON.parse(readFileSync(join(dirname(dist), "package.json"), "utf8"));
		if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== "1.10.0") return;
		const { InteractiveMode } = await import(pathToFileURL(join(dist, "modes/interactive/interactive-mode.js")).href) as {
			InteractiveMode?: { prototype: SuspendHost };
		};
		if (InteractiveMode?.prototype) return bindCleanSuspend(InteractiveMode.prototype, notice);
	} catch {
		// Unknown native installation: keep Pi's own suspension behavior.
	}
}
