import { JsonlSessionClient } from "../transport/session.ts";

export class TerminalClient extends JsonlSessionClient {
	constructor(cwd: string, root: string, files?: string[]) {
		super(cwd, {
			HARMONY_TERMINAL_ROOT: root,
			...(files === undefined ? {
				HARMONY_TERMINAL_MODE: process.env.HARMONY_TERMINAL_MODE,
				HARMONY_TERMINAL_TRUSTED: process.env.HARMONY_TERMINAL_TRUSTED,
			} : {
				HARMONY_TERMINAL_MODE: "isolated", HARMONY_TERMINAL_TRUSTED: "0",
				HARMONY_TERMINAL_FILES: JSON.stringify(files),
			}),
		}, "Terminal");
	}
}
