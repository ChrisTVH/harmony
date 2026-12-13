import { JsonlSessionClient } from "../jsonl-session.ts";

export class TerminalClient extends JsonlSessionClient {
	constructor(cwd: string, root: string) {
		super(cwd, { HARMONY_TERMINAL_ROOT: root }, "Terminal");
	}
}
