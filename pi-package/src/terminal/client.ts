import { JsonlSessionClient } from "../transport/session.ts";
import { parseTerminalResult, type TerminalResult } from "./schema.ts";

export const MAX_WAIT_MS = 15_000;
export const FOREGROUND_WAIT_MS = 5_000;
export const WAIT_SLICE_MS = 750;

export class TerminalClient extends JsonlSessionClient {
	constructor(cwd: string, root: string, files?: string[], timeoutMs?: number) {
		super(cwd, {
			HARMONY_TERMINAL_ROOT: root,
			...(files === undefined ? {
				HARMONY_TERMINAL_MODE: process.env.HARMONY_TERMINAL_MODE,
				HARMONY_TERMINAL_TRUSTED: process.env.HARMONY_TERMINAL_TRUSTED,
			} : {
				HARMONY_TERMINAL_MODE: "isolated", HARMONY_TERMINAL_TRUSTED: "0",
				HARMONY_TERMINAL_FILES: JSON.stringify(files),
			}),
		}, "Terminal", false, timeoutMs);
	}

	public async collect(start: TerminalResult, until: number, assertCurrent: () => void,
		signal?: AbortSignal): Promise<TerminalResult> {
		let page = start;
		while ((page.state === "running" || page.state === "stopping") && !("output_redacted" in page) &&
			!page.output && !page.more_output && page.dropped_bytes === 0) {
			const wait_ms = Math.min(WAIT_SLICE_MS, Math.floor(until - performance.now()));
			if (wait_ms <= 0) break;
			const id: string = page.session_id;
			page = parseTerminalResult(await this.request(
				"terminal.write_stdin", { session_id: id, wait_ms }, signal, assertCurrent,
			), 0, id);
		}
		return page;
	}
}
