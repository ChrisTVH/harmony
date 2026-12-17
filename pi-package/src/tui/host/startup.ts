import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";

interface StartupHost {
	version: string;
	keys: Pick<KeybindingsManager, "getKeys">;
}

/** Resolve against the running CLI, not Harmony's separate peer dependencies. */
export async function startupHost(): Promise<StartupHost | undefined> {
	try {
		const entry = process.argv[1];
		if (!entry) return undefined;
		const cli = realpathSync(entry);
		const pkg = JSON.parse(readFileSync(join(dirname(dirname(cli)), "package.json"), "utf8"));
		if (pkg.name !== "@earendil-works/pi-coding-agent" ||
			typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(pkg.version)) return undefined;
		const location = createRequire(cli).resolve("@earendil-works/pi-tui");
		const tui = await import(pathToFileURL(location).href) as typeof import("@earendil-works/pi-tui");
		return { version: pkg.version, keys: tui.getKeybindings() };
	} catch {
		// If the runtime layout is different, keep Pi's built-in header intact.
		return undefined;
	}
}
