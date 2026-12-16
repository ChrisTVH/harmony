import { notifyOperator, selectOption } from "../tui/host/operator.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HarmonyError } from "../transport/frame.ts";
import type { TerminalClient } from "./client.ts";
import { parseTerminalStatus, parseTerminalStop, type TerminalResult, type TerminalStatus } from "./schema.ts";

import type { CommandChoice } from "../commands/router.ts";

const ENTRY = "harmony-terminal-completed";
const POLL_MS = 250;
// The backend retains 32 sessions for 60 seconds; keep a full 10-minute
// lifetime plus retention so a busy turn cannot evict a still-running job.
const MAX_JOBS = 384;
const RETENTION_MS = 60_000;
const Notice = Type.String({ pattern: "^Harmony Terminal #[0-9]+: (exited( \\(code -?[0-9]+\\)| \\(signal [0-9]+\\))?|timed out|cancelled)\\.$" });

interface Job {
	label: number;
	expiresAt: number;
	state: { kind: "running" } | { kind: "unobserved" } | { kind: "complete"; notice: string };
	authorized(): boolean;
}

function completion(label: number, result: TerminalStatus): string | undefined {
	switch (result.state) {
		case "running":
		case "stopping":
			return undefined;
		case "cancelled":
			return `Harmony Terminal #${label}: cancelled.`;
		case "timed_out":
			return `Harmony Terminal #${label}: timed out.`;
		case "exited": {
			const detail = result.exit_code !== null ? ` (code ${result.exit_code})` :
				result.signal !== null ? ` (signal ${result.signal})` : "";
			return `Harmony Terminal #${label}: exited${detail}.`;
		}
	}
}

export function registerTerminalNotices(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(ENTRY, ({ data }, _options, theme) => {
		if (!Value.Check(Notice, data)) return;
		return {
			render(width) {
				const lines: string[] = [];
				if (width > 0) for (let offset = 0; offset < data.length; offset += width) {
					lines.push(theme.fg("muted", data.slice(offset, offset + width)));
				}
				return lines;
			},
			invalidate() {},
		};
	});
}

export class TerminalJobs {
	private readonly pending = new Map<string, Job>();
	private readonly lifetime = new AbortController();
	private timer?: ReturnType<typeof setTimeout>;
	private polling = false;

	constructor(private readonly client: TerminalClient, private readonly pi: Pick<ExtensionAPI, "appendEntry">,
		private readonly nextLabel: () => number, private readonly canPublish: () => boolean,
		private readonly hasCurrentPolicy: () => boolean, private readonly revoke: () => Promise<void>) {}

	public hasPending(): boolean {
		this.pruneExpired();
		return this.pending.size > 0;
	}

	public clear(): void {
		this.lifetime.abort();
		clearTimeout(this.timer);
		this.timer = undefined;
		this.pending.clear();
	}

	public track(result: TerminalResult, ctx: ExtensionContext, timeoutMs: number, authorized: () => boolean): number | undefined {
		if (this.lifetime.signal.aborted || !ctx.hasUI ||
			(result.state !== "running" && result.state !== "stopping")) return;
		this.pruneExpired();
		if (this.pending.size >= MAX_JOBS) {
			const oldestComplete = [...this.pending].find(([, job]) => job.state.kind === "complete");
			if (!oldestComplete) return;
			this.pending.delete(oldestComplete[0]);
		}
		const label = this.nextLabel();
		this.pending.set(result.session_id, {
			label, expiresAt: performance.now() + timeoutMs + RETENTION_MS, state: { kind: "output_redacted" in result ? "unobserved" : "running" }, authorized,
		});
		this.schedule(ctx);
		return label;
	}

	private available(): [string, Job][] {
		if (this.client.isClosed || this.lifetime.signal.aborted || !this.hasCurrentPolicy()) return [];
		this.pruneExpired();
		return [...this.pending].filter(([, job]) => job.state.kind !== "complete" && job.authorized());
	}

	public stopChoices(): CommandChoice[] {
		return this.available().filter(([, job]) => job.state.kind === "running")
			.map(([, job]) => ({ value: String(job.label), label: `#${job.label}` }));
	}

	public async stop(requested: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI || !await this.checkPolicy(ctx)) return;
		const available = this.available();
		if (this.client.isClosed || available.length === 0) {
			notifyOperator(ctx.ui, "No active Harmony terminal jobs in this session.", "info");
			return;
		}
		const label = (job: Job): string => `#${job.label}`;
		const selected = requested ? "#" + requested : await selectOption(ctx.ui,
			"Stop a Harmony terminal job", ["Keep running", ...available.map(([, job]) => label(job))],
		);
		if (!selected || selected === "Keep running" || !await this.checkPolicy(ctx)) return;
		const found = available.find(([, job]) => label(job) === selected);
		if (!found) {
			notifyOperator(ctx.ui, "No active Harmony terminal job matches that number.", "warning");
			return;
		}
		const [id, job] = found;
		if (this.pending.get(id) !== job || !job.authorized() || this.lifetime.signal.aborted) {
			notifyOperator(ctx.ui, "That Harmony terminal job is no longer active here.", "info");
			return;
		}
		try {
			const result = parseTerminalStop(await this.client.request(
				"terminal.stop", { session_id: id }, this.lifetime.signal, () => {
					if (this.pending.get(id) !== job || !job.authorized()) throw new Error("Terminal job no longer available.");
				},
			), id);
			if (!await this.checkPolicy(ctx) || !job.authorized() || this.lifetime.signal.aborted) return;
			if (job.state.kind === "unobserved") this.pending.delete(id);
			notifyOperator(ctx.ui, result.state === "stopping" ?
				`Stop requested for Harmony Terminal ${selected}.` :
				`Harmony Terminal ${selected} is no longer running.`, "info");
		} catch (error) {
			if (!await this.checkPolicy(ctx) || !job.authorized() || this.lifetime.signal.aborted) return;
			const code = error instanceof HarmonyError ? error.code : undefined;
			if (code === "terminal_session_not_found") {
				this.pending.delete(id);
				notifyOperator(ctx.ui, "That Harmony terminal job has expired.", "info");
			} else if (code === "permission_denied") {
				notifyOperator(ctx.ui, "The local policy does not permit stopping this job.", "warning");
			} else if (code === "permission_required") {
				notifyOperator(ctx.ui, "The local policy requires approval, but this stop command has no approval channel. No stop was sent to the job.", "warning");
			} else {
				notifyOperator(ctx.ui, "Harmony could not verify that the job stopped.", "warning");
			}
		}
	}

	private async checkPolicy(ctx?: ExtensionContext): Promise<boolean> {
		if (this.lifetime.signal.aborted) return false;
		if (this.hasCurrentPolicy()) return true;
		await this.revoke();
		notifyOperator(ctx?.ui, "The terminal policy changed. Harmony closed the previous terminal connection.", "warning");
		return false;
	}

	private pruneExpired(): void {
		const now = performance.now();
		for (const [id, job] of this.pending) {
			if (job.state.kind !== "complete" && job.expiresAt <= now) this.pending.delete(id);
		}
	}

	private schedule(ctx: ExtensionContext): void {
		if (this.timer || this.polling || this.lifetime.signal.aborted || this.pending.size === 0) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.poll(ctx);
		}, POLL_MS);
		this.timer.unref();
	}

	private async poll(ctx: ExtensionContext): Promise<void> {
		this.polling = true;
		try {
			if (!await this.checkPolicy()) return;
			this.pruneExpired();
			for (const [id, job] of [...this.pending]) {
				try {
					if (this.lifetime.signal.aborted || this.client.isClosed || !job.authorized()) {
						this.pending.delete(id);
						continue;
					}
					if (job.state.kind === "running") {
						const value = await this.client.request("terminal.status", { session_id: id }, this.lifetime.signal, () => {
							if (this.pending.get(id) !== job || !job.authorized()) throw new Error("Terminal job no longer available.");
						});
						if (!await this.checkPolicy()) return;
						if (this.pending.get(id) !== job || this.client.isClosed || !job.authorized()) {
							this.pending.delete(id);
							continue;
						}
						const notice = completion(job.label, parseTerminalStatus(value, id));
						if (notice) job.state = { kind: "complete", notice };
					}
					// Custom entries are not model messages, but do advance Pi's branch leaf.
					if (job.state.kind === "complete" && this.canPublish() && ctx.isIdle()) {
						this.pending.delete(id);
						this.pi.appendEntry(ENTRY, job.state.notice);
					}
				} catch {
					if (!await this.checkPolicy()) return;
					this.pending.delete(id);
				}
			}
		} finally {
			this.polling = false;
			this.schedule(ctx);
		}
	}
}
