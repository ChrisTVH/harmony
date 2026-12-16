import type { Topic } from "./client.ts";
import type { ProjectSlot } from "./project.ts";

export const MAX_TOPIC_PROMPT_BYTES = 16_384;

// Honor a leading operator instruction without inspecting the rest of a
// potentially large prompt. Quoted examples and code do not count.
export function skipMemoryForPrompt(prompt: string): boolean {
	const start = prompt.slice(0, 512).replace(/^(?:[ \t]*\r?\n)*/u, "");
	return /^ {0,3}(?:sin (?:usar |consultar )?(?:la )?(?:memoria|memory)|no (?:uses|consultes|utilices) (?:la )?(?:memoria|memory)|without (?:using )?memory|(?:do not|don't) (?:use|consult) memory)(?=$|[ \t]*(?:[.,;:!?]|\r?\n|$))/iu.test(start);
}


// A conservative, bilingual pilot. Use whole words or phrases rather than
// substring matches. These are retrieval hints, not inferences saved in Memory.
const topics: ReadonlyArray<readonly [Topic, RegExp]> = [
	["writing", /\b(?:writing|write|draft|rewrite|redacta(?:r)?|reescribe|redaccion|formato de respuesta|writing-examples|writing-format|memory\/writing)\b/u],
	["coding", /\b(?:coding|code explanation|explain(?: the| this)? (?:code|function)|how (?:does|do) (?:this |the )?(?:code|function|method) work|explica(?: como funciona)?(?: el| este| la| esta)? (?:codigo|funcion|metodo)|como funciona (?:este |el |esta |la )?(?:codigo|funcion|metodo)|programacion|coding-explanation|memory\/coding)\b/u],
	["workflow", /\b(?:workflow|tests?|testing|test suite|pruebas?|code review|review findings|revision de codigo|hallazgos|documentation|documentacion|references?|sources?|referencias?|fuentes?|test-scope|review-order|reference-order|memory\/workflow)\b/u],
];

function instructionText(prompt: string): string {
	let fence: string | undefined;
	let quote = false;
	const instructions: string[] = [];
	for (const line of prompt.split(/\r?\n/u)) {
		const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		if (fence) {
			if (delimiter?.[1] && delimiter[1][0] === fence[0] &&
				delimiter[1].length >= fence.length && !delimiter[2]?.trim()) fence = undefined;
			continue;
		}
		if (!line.trim()) { quote = false; continue; }
		if (/^ {0,3}>/u.test(line)) { quote = true; continue; }
		// A block quote can continue on an unmarked line until a blank line.
		if (quote || /^(?: {4}|\t)/u.test(line)) continue;
		if (delimiter?.[1]) { fence = delimiter[1]; continue; }
		instructions.push(line.replace(/`+[^`]*`+|“[^”]*”|"[^"]*"|«[^»]*»/gu, " "));
	}
	return instructions.join("\n");
}

export function relevantMemoryTopics(prompt: string): ReadonlySet<Topic> {
	if (Buffer.byteLength(prompt) > MAX_TOPIC_PROMPT_BYTES) return new Set();
	const clean = cleanInstructions(prompt);
	return new Set(topics.filter(([, pattern]) => pattern.test(clean)).map(([topic]) => topic));
}


function cleanInstructions(prompt: string): string {
	return instructionText(prompt).normalize("NFD").toLowerCase().replace(/\p{M}/gu, "");
}

export function relevantProjectPreferences(prompt: string): ReadonlySet<ProjectSlot> {
	const relevant = new Set<ProjectSlot>();
	if (Buffer.byteLength(prompt) > MAX_TOPIC_PROMPT_BYTES || skipMemoryForPrompt(prompt)) return relevant;
	// Paired examples can span physical lines; a single apostrophe in
	// ordinary prose and contractions is not a quotation delimiter.
	const evidence = cleanInstructions(prompt).replace(
		/(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])|‘[^’]*’|“[^”]*”|"[^"]*"|«[^»]*»|`+[^`]*`+/gu, " ");
	if (/\b(?:tests?|testing|test-scope|pruebas?)\b/u.test(evidence)) relevant.add("test-scope");
	if (/\b(?:code review|review findings|review-order|revision (?:de codigo|de calidad|de los cambios)|revisa(?:r)? (?:el codigo|los cambios)|hallazgos)\b/u.test(evidence)) {
		relevant.add("review-order");
	}
	if (/\b(?:reference-order|references?|sources?(?![ \t]+code\b)|documentation|referencias?|fuentes?|documentacion)\b/u.test(evidence)) {
		relevant.add("reference-order");
	}
	return relevant;
}
