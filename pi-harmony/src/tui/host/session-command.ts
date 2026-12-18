import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { SESSION_ID_INPUT } from "../../sessions/retention/files.ts";
import { replaceMethod } from "./presentation-binding.ts";

export const SESSION_MUTATIONS = { delete: "delete", archive: "archive", restore: "restore-id" } as const;
const MANAGE = "/harmony sessions manage";

export function sessionSubmission(text: string): string {
	if (/[\r\n]/u.test(text)) return text;
	const [command, action, id, ...extra] = text.trim().split(/\s+/u);
	if (command !== "/session" || extra.length) return text;
	if (!action) return MANAGE;
	if (!id && action === "stats") return "/session";
	if (!id && action === "children") return "/harmony sessions children";
	if (id && SESSION_ID_INPUT.test(id) && (action === "delete" || action === "archive" || action === "restore")) {
		return "/harmony sessions " + SESSION_MUTATIONS[action] + " " + id;
	}
	return text;
}

type Submit = (text: string) => void | Promise<void>;
interface SubmitHost {
	setupEditorSubmitHandler(): void;
	defaultEditor: { onSubmit?: Submit };
	isExtensionCommand(text: string): boolean;
}

const installed = Symbol.for("harmony.tui.sessionCommand");

export function bindSessionCommand(host: SubmitHost): void {
	const setup = host.setupEditorSubmitHandler;
	if (typeof setup !== "function" || installed in setup || typeof host.isExtensionCommand !== "function") return;
	function bind(this: SubmitHost) {
		setup.call(this);
		const editor = this.defaultEditor;
		const submit = editor?.onSubmit;
		if (typeof submit !== "function") return;
		replaceMethod(editor, "onSubmit", text => {
			// Completion (including Enter from /ses) and the editor's configured
			// submit key have already resolved the actual command at this point.
			const replacement = sessionSubmission(text);
			return submit.call(editor, replacement !== text && this.isExtensionCommand(MANAGE) ? replacement : text);
		});
	}
	Object.defineProperty(bind, installed, { value: true });
	replaceMethod(host, "setupEditorSubmitHandler", bind);
}

export async function installSessionCommand(entry = process.argv[1]): Promise<void> {
	if (!entry) return;
	try {
		const dist = dirname(realpathSync(entry));
		const pkg = JSON.parse(readFileSync(join(dirname(dist), "package.json"), "utf8"));
		if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== "1.10.0") return;
		const { InteractiveMode } = await import(pathToFileURL(join(dist, "modes/interactive/interactive-mode.js")).href) as {
			InteractiveMode?: { prototype: SubmitHost };
		};
		if (InteractiveMode) bindSessionCommand(InteractiveMode.prototype);
	} catch {
		// Unsupported Pi layouts still expose the explicit /harmony route.
	}
}
