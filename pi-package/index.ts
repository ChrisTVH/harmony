import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import authorizedSources from "./extensions/authorized-sources.ts";
import discovery from "./extensions/discovery.ts";
import guidance from "./extensions/guidance.ts";
import { registerInteraction } from "./extensions/interaction.ts";
import patch from "./extensions/patch.ts";
import { planCommands } from "./extensions/plan.ts";
import question from "./extensions/question.ts";
import read from "./extensions/read.ts";
import secondary from "./extensions/secondary.ts";
import status from "./extensions/status.ts";
import { registerTerminal } from "./extensions/terminal.ts";
import webProvenance from "./extensions/web-provenance.ts";
import webfetch from "./extensions/webfetch.ts";
import websearch from "./extensions/websearch.ts";
import { registerHarmonyCommands } from "./src/commands/router.ts";
import { registerGoals } from "./src/goals/operator.ts";

export default function (pi: ExtensionAPI): void {
	authorizedSources(pi);
	discovery(pi);
	const goals = registerGoals(pi);
	guidance(pi);
	const permissions = registerInteraction(pi);
	patch(pi);
	const plan = planCommands(pi);
	question(pi);
	read(pi);
	secondary(pi);
	status(pi);
	const terminal = registerTerminal(pi);
	webProvenance(pi);
	webfetch(pi);
	websearch(pi);
	registerHarmonyCommands(pi, [...goals, ...permissions, ...plan, ...terminal]);
}
