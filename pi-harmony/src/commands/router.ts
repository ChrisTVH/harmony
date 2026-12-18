import { addAutocomplete, notifyOperator } from "../tui/host/operator.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { harmonyAutocomplete } from "../tui/editor/autocomplete.ts";

export interface CommandChoice {
	value: string;
	label: string;
	description?: string;
}

export interface CommandArgument {
	usage: string;
	required?: boolean;
	maxLength?: number;
	valid(value: string): boolean;
	acceptsPrefix?(value: string): boolean;
	choices?(): readonly CommandChoice[] | Promise<readonly CommandChoice[]>;
}

export interface CommandRoute {
	group: string;
	action: string;
	description: string;
	argument?: CommandArgument;
	run(ctx: ExtensionCommandContext, argument?: string): Promise<void>;
}

const NAME = "harmony";
const MAX_INPUT = 256;

function retiredCommand(text: string): string | undefined {
	const name = /^\s*\/harmony-(goal|permissions|plan|terminal-stop)(?=\s|$)/u.exec(text)?.[1];
	switch (name) {
		case "goal": return "/harmony goal";
		case "permissions": return "/harmony permissions";
		case "plan": return "/harmony plan show";
		case "terminal-stop": return "/harmony terminal stop";
		default: return undefined;
	}
}


function words(input: string): string[] {
	return input.match(/[^\s]+/gu) ?? [];
}

function inputLimit(route: CommandRoute | undefined): number {
	if (!route?.argument?.maxLength) return MAX_INPUT;
	return Math.max(MAX_INPUT, route.group.length + route.action.length + 2 + route.argument.maxLength);
}

function nonempty(items: CommandChoice[]): CommandChoice[] | null {
	return items.length === 0 ? null : items;
}

function usage(route: CommandRoute): string {
	return [`/${NAME}`, route.group, route.action, route.argument?.usage].filter(Boolean).join(" ");
}

export function positiveId(value: string): boolean {
	return /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));
}

export async function completeCommands(routes: readonly CommandRoute[], input: string): Promise<CommandChoice[] | null> {
	if (input.length > Math.max(MAX_INPUT, ...routes.map(inputLimit)) || /[\r\n]/u.test(input)) return null;
	const chunks = words(input);
	const prefix = /\s$/u.test(input) ? "" : chunks.pop() ?? "";
	const [group, action] = chunks;
	const matches = (value: string): boolean => value.startsWith(prefix);
	if (group === undefined) {
		return nonempty([...new Set(routes.map(route => route.group))].filter(matches)
			.map(value => ({ value: value + " ", label: value })));
	}
	if (action === undefined) {
		return nonempty(routes.filter(route => route.group === group && matches(route.action)).map(route => ({
			value: `${group} ${route.action}${route.argument ? " " : ""}`, label: route.action, description: route.description,
		})));
	}
	if (chunks.length !== 2) return null;
	const route = routes.find(route => route.group === group && route.action === action);
	if (input.length > inputLimit(route)) return null;
	const argument = route?.argument;
	if (!argument?.choices || (argument.maxLength !== undefined && prefix.length > argument.maxLength) || (prefix && argument.acceptsPrefix && !argument.acceptsPrefix(prefix))) return null;
	try {
		const options = await argument.choices();
		return nonempty(options.filter(item => matches(item.value) && argument.valid(item.value)).map(item => ({
			...item, value: `${group} ${action} ${item.value}`,
		})));
	} catch { return null; }
}

export function registerHarmonyCommands(pi: ExtensionAPI, routes: readonly CommandRoute[]): void {
	if (routes.length === 0) return;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI) addAutocomplete(ctx.ui, harmonyAutocomplete);
	});
	pi.on("input", ({ text, source }, ctx) => {
		if (source === "extension") return;
		const replacement = retiredCommand(text);
		if (!replacement) return;
		// Removed operator commands must not fall through as model prompts.
		if (ctx.hasUI) notifyOperator(ctx.ui, `This Harmony command moved. Use ${replacement}.`, "warning");
		return { action: "handled" };
	});
	pi.registerCommand(NAME, {
		description: "Harmony operator commands. Press Tab to explore available subcommands.",
		getArgumentCompletions: input => completeCommands(routes, input),
		async handler(input, ctx) {
			if (!ctx.hasUI) return;
			if (input.length > Math.max(MAX_INPUT, ...routes.map(inputLimit)) || /[\r\n]/u.test(input)) {
				notifyOperator(ctx.ui, "Use a single Harmony command within its argument limit.", "warning");
				return;
			}
			const [group, action, argument, ...extra] = words(input);
			const route = routes.find(candidate => candidate.group === group && candidate.action === action);
			if (!route) {
				const matchingGroup = routes.filter(candidate => candidate.group === group);
				const available = matchingGroup.length > 0 ? matchingGroup : routes;
				notifyOperator(ctx.ui, available.map(usage).join("\n"), action === undefined ? "info" : "warning");
				return;
			}
			if (input.length > inputLimit(route) || extra.length ||
				(argument === undefined ? route.argument?.required : !route.argument?.valid(argument))) {
				notifyOperator(ctx.ui, `Usage: ${usage(route)}`, "warning");
				return;
			}
			await route.run(ctx, argument);
		},
	});
}
