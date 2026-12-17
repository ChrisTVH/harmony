// Only tools with both a primary and a separately scoped secondary
// handler belong here. Catalogue entries describe exposure, not grants.
import { LIST_TOOL, ListParameters } from "../discovery/schema.ts";
import { PATCH_SYNTAX_DESCRIPTION, PATCH_SYNTAX_TOOL } from "../patch/syntax-contract.ts";
import { ScratchParameters } from "../scratch/operations.ts";
import { SCRATCH_TOOL } from "../scratch/errors.ts";
import { Type } from "typebox";
import { FindParameters, GrepParameters } from "./delegation/search.ts";

export const MAX_SECONDARY_PATCH_BYTES = 4096;
export const MAX_SECONDARY_PATCH_ARGUMENT_BYTES = 8192;
const SecondaryPatchSyntaxParameters = Type.Object({
	patchText: Type.String({ maxLength: MAX_SECONDARY_PATCH_BYTES }),
}, { additionalProperties: false });
export const SecondaryReadParameters = Type.Object({
	path: Type.String({ minLength: 1, maxLength: 512 }),
}, { additionalProperties: false });

const definitions = [
	{ name: "harmony_find", actions: ["read", "discover"], gate: "search", parameters: FindParameters,
		description: "Find paths recursively by glob inside one exact approved directory. Up to 16 visible files, no file contents. Hidden files and unapproved subtrees are excluded." },
	{ name: "harmony_grep", actions: ["read", "discover"], gate: "search", parameters: GrepParameters,
		description: "Search approved text recursively by literal or regex in one exact approved directory. Up to eight matching lines, with no surrounding context. Hidden files and unapproved subtrees are excluded." },
	{ name: LIST_TOOL, actions: ["read", "discover"], gate: "list", parameters: ListParameters,
		description: "List one exact operator-approved project directory without recursion. Default and maximum 16 entries per page; pass next_after as after. No file contents." },
	{ name: PATCH_SYNTAX_TOOL, actions: ["patch.syntax"], gate: "patchSyntax", parameters: SecondaryPatchSyntaxParameters,
		description: PATCH_SYNTAX_DESCRIPTION + ` Secondary limits: ${MAX_SECONDARY_PATCH_BYTES} UTF-8 bytes of patch text and ${MAX_SECONDARY_PATCH_ARGUMENT_BYTES} bytes of JSON arguments.` },
	{ name: "harmony_read", actions: ["read"], gate: "liveRead", parameters: SecondaryReadParameters,
		description: "Read a permitted relative project text file (up to 4096 bytes). Live content requires operator review." },
	{ name: SCRATCH_TOOL, workerName: "scratch_files", actions: [], gate: "scratch", parameters: ScratchParameters,
		description: "Use private temporary text files for this assignment only. list needs no path; read, write and remove need an exact /tmp/harmony/ path; only write takes text. The whole tool argument object is limited to 2 KiB. No secrets, project files, shell or network. Nothing is automatically shared or saved when the assignment ends." },
] as const;

export const sharedAgentTools = definitions;
export type SharedSecondaryGate = (typeof definitions)[number]["gate"];
