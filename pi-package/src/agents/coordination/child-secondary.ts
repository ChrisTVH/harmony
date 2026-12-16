import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { recipientLabel } from "../../interaction/delivery.ts";
import { quotedField as quote } from "../../interaction/quote.ts";
import { secondaryEndpoint, type Endpoint } from "../delegation/config.ts";
import { askVerifiedSecondary, requestBoundedCompletion, type Message } from "../delegation/provider.ts";
import type { ApprovalPreview } from "./coordinator.ts";
import type { WorkerConfig } from "./contract.ts";

const Args = Type.Object({ task: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false });
const Call = Type.Object({
	id: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,96}$" }), type: Type.Literal("function"),
	function: Type.Object({ name: Type.Literal("request_secondary"), arguments: Type.String({ maxLength: 2048 }) }),
});
const Completion = Type.Object({ model: Type.String(), choices: Type.Tuple([Type.Object({
	finish_reason: Type.Union([Type.Literal("tool_calls"), Type.Literal("stop")]),
	message: Type.Object({ role: Type.Literal("assistant"), content: Type.Union([Type.Null(), Type.String({ maxLength: 8192 })]),
		tool_calls: Type.Optional(Type.Tuple([Call])) }),
})]) });
const tools = [{ type: "function", function: { name: "request_secondary",
	description: "Ask the configured read-only secondary for text analysis of a short task. The operator must review the exact text. No files or other tools.",
	parameters: Args } }];

export interface SecondaryBranch {
	config: WorkerConfig;
	instructions: string;
	verify(preview: ApprovalPreview, signal: AbortSignal): Promise<boolean>;
	review(preview: ApprovalPreview, text: string, signal: AbortSignal): Promise<boolean>;
}

type Outcome = { kind: "report"; text: string } | { kind: "delegate"; task: string; call: Static<typeof Call> };

function analyze(raw: unknown, model: string, canDelegate: boolean): Outcome {
	if (!Value.Check(Completion, raw) || raw.model !== model) throw new Error("Invalid child completion.");
	const { message, finish_reason } = raw.choices[0];
	if (finish_reason === "stop" && message.tool_calls === undefined && message.content?.trim() &&
		Buffer.byteLength(message.content) <= 8192 && !message.content.includes("\0")) {
		return { kind: "report", text: message.content };
	}
	const call = message.tool_calls?.[0];
	if (!canDelegate || finish_reason !== "tool_calls" || !call) throw new Error("Unexpected child operation.");
	const params: unknown = JSON.parse(call.function.arguments);
	if (!Value.Check(Args, params) || !params.task.trim() || params.task.includes("\0") || Buffer.byteLength(params.task) > 2048) {
		throw new Error("Invalid secondary task.");
	}
	return { kind: "delegate", task: params.task, call };
}

export async function runChildSecondary(endpoint: Endpoint, messages: Message[], preview: ApprovalPreview,
	signal: AbortSignal, branch: SecondaryBranch): Promise<string> {
	const worker = secondaryEndpoint({ HARMONY_SECONDARY_ENDPOINT: branch.config.url, HARMONY_SECONDARY_MODEL: branch.config.model });
	const label = recipientLabel({ provider: "primary-secondary", api: "openai-completions", baseUrl: worker.url, id: worker.model });
	const verify = async (): Promise<void> => {
		signal.throwIfAborted();
		if (!await branch.verify(preview, signal)) throw new DOMException("The descendant assignment lost authority.", "AbortError");
		signal.throwIfAborted();
	};
	const ask = (transcript: readonly unknown[], allow: boolean): Promise<unknown> =>
		requestBoundedCompletion(endpoint, JSON.stringify({
			model: endpoint.model, messages: transcript, ...(allow ? { tools, parallel_tool_calls: false } : {}),
			stream: false, max_tokens: 2048,
		}), AbortSignal.any([signal, AbortSignal.timeout(25_000)]));

	await verify();
	const first = analyze(await ask(messages, true), endpoint.model, true);
	await verify();
	if (first.kind === "report") return first.text;

	let result = { status: "not_approved", text: "" };
	if (await branch.review(preview, [
		"Secondary destination: " + quote(label),
		"Secondary instructions: " + quote(branch.instructions),
		"Exact task; no evidence or history: " + quote(first.task),
	].join("\n"), signal)) {
		await verify();
		const answer = await askVerifiedSecondary(worker, [
			{ role: "system", content: "You are a text-only Harmony secondary. No tools, files, or other agents are available.\n" + branch.instructions },
			{ role: "user", content: JSON.stringify({ task: first.task }) },
		], AbortSignal.any([signal, AbortSignal.timeout(25_000)]), { read: false, question: false });
		await verify();
		if (answer.kind !== "answer" || answer.text.includes("\0") || Buffer.byteLength(answer.text) > 4096) {
			throw new Error("Invalid secondary report.");
		}
		if (await branch.review(preview, [
			"Return only this untrusted report to: " + quote(preview.assignment.recipient),
			"Exact report: " + quote(answer.text),
		].join("\n"), signal)) result = { status: "untrusted_report", text: answer.text };
	}
	await verify();
	const final = analyze(await ask([...messages,
		{ role: "assistant", content: null, tool_calls: [first.call] },
		{ role: "tool", tool_call_id: first.call.id, content: JSON.stringify(result) },
	], false), endpoint.model, false);
	await verify();
	if (final.kind !== "report") throw new Error("A child may delegate only once.");
	return final.text;
}
