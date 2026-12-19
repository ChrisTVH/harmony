// Only tools with both a primary and a separately scoped secondary
// handler belong here. Catalogue entries describe exposure, not grants.
import { PROJECT_TOOLS } from "../knowledge/contract.ts";
import {
  ReadKnowledge,
  WriteKnowledgeParameters,
  SECONDARY_KNOWLEDGE_READ,
  SECONDARY_KNOWLEDGE_WRITE,
} from "./delegation/knowledge-contract.ts";
import { LIST_TOOL, ListParameters } from "../discovery/schema.ts";
import {
  MAX_SECONDARY_PATCH_ARGUMENT_BYTES,
  MAX_SECONDARY_PATCH_BYTES,
  PATCH_SYNTAX_DESCRIPTION,
  PATCH_SYNTAX_TOOL,
} from "../patch/syntax-contract.ts";
import { ScratchParameters } from "../scratch/operations.ts";
import { SCRATCH_TOOL } from "../scratch/errors.ts";
import {
  QUESTION_ACTION,
  QUESTION_TOOL,
  SECONDARY_QUESTION_TOOL,
  SecondaryQuestionParameters,
} from "../questions/contract.ts";
import { SKILL_TOOL, SkillParameters } from "../skills/contract.ts";
import {
  SECONDARY_FETCH_TOOL,
  SECONDARY_SEARCH_TOOL,
  SecondaryFetchParameters,
  SecondarySearchParameters,
} from "./delegation/web-contract.ts";
import { CODE_TOOL } from "../codemode/policy.ts";
import {
  SECONDARY_MCP_LIST_TOOL,
  SECONDARY_MCP_TOOL,
  SecondaryMcpListParameters,
  SecondaryMcpParameters,
} from "./delegation/mcp-contract.ts";
import { SecondaryCodeParameters } from "./delegation/code-contract.ts";
import { Type } from "typebox";
import { FindParameters, GrepParameters } from "./delegation/search.ts";

export {
  MAX_SECONDARY_PATCH_ARGUMENT_BYTES,
  MAX_SECONDARY_PATCH_BYTES,
} from "../patch/syntax-contract.ts";
const SecondaryPatchSyntaxParameters = Type.Object(
  {
    patchText: Type.String({ maxLength: MAX_SECONDARY_PATCH_BYTES }),
  },
  { additionalProperties: false },
);
export const SecondaryReadParameters = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false },
);

export const SecondaryPatchPreview = Type.Object(
  {
    patchText: Type.String({
      minLength: 1,
      maxLength: MAX_SECONDARY_PATCH_BYTES,
    }),
  },
  { additionalProperties: false },
);
export const SecondaryPatchApply = Type.Object(
  {
    revision: Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" }),
  },
  { additionalProperties: false },
);
export const SecondaryTerminal = Type.Object(
  {
    command: Type.String({ minLength: 1, maxLength: 1024 }),
  },
  { additionalProperties: false },
);

const definitions = [
  {
    name: SECONDARY_MCP_LIST_TOOL,
    actions: ["mcp.resource.list"],
    gate: "mcpList",
    parameters: SecondaryMcpListParameters,
    description:
      "List only assigned MCP resource URIs found on the first page of one approved local server. Does not fetch text, return metadata or enumerate other servers.",
  },
  {
    name: SECONDARY_MCP_TOOL,
    actions: ["mcp.resource.read"],
    gate: "mcpResource",
    parameters: SecondaryMcpParameters,
    description:
      "Request an individually reviewed read of one exact assigned MCP text resource by server and URI. No listing, templates, or MCP tool execution.",
  },
  {
    name: CODE_TOOL,
    actions: ["code.execute"],
    gate: "codeMode",
    parameters: SecondaryCodeParameters,
    description:
      "Request one reviewed foreground JavaScript calculation. Nested inputs, if offered, are tools.harmony_read({path}) for reviewed file text, tools.harmony_read_mcp_resource({server, uri}) for shared MCP text, tools.harmony_read_mcp_listing({server}) for a shared filtered listing, and tools.harmony_read_web_evidence({action, resource}) for shared Web text. They cannot approve or fetch new data. No @options, temporary files or new operations.",
  },
  {
    name: SECONDARY_FETCH_TOOL,
    actions: ["web.fetch"],
    gate: "webFetch",
    parameters: SecondaryFetchParameters,
    description:
      "Request a reviewed read of an exact assigned public HTTPS URL. Redirects and links are never followed.",
  },
  {
    name: SECONDARY_SEARCH_TOOL,
    actions: ["web.search"],
    gate: "webSearch",
    parameters: SecondarySearchParameters,
    description:
      "Request a reviewed exact assigned search query. Only direct providers; no account-backed Codex fallback.",
  },
  {
    name: SKILL_TOOL,
    actions: ["skill"],
    gate: "skill",
    parameters: SkillParameters,
    description:
      "Request reviewed guidance from one exact assigned Harmony SKILL.md. No bundled files, scripts, or new permissions.",
  },
  {
    name: "harmony_find",
    actions: ["read", "discover"],
    gate: "search",
    parameters: FindParameters,
    description:
      "Find paths recursively by glob inside one exact approved directory. Up to 16 visible files, no file contents. Hidden files and unapproved subtrees are excluded.",
  },
  {
    name: "harmony_grep",
    actions: ["read", "discover"],
    gate: "search",
    parameters: GrepParameters,
    description:
      "Search approved text recursively by literal or regex in one exact approved directory. Up to eight matching lines, with no surrounding context. Hidden files and unapproved subtrees are excluded.",
  },
  {
    name: LIST_TOOL,
    actions: ["read", "discover"],
    gate: "list",
    parameters: ListParameters,
    description:
      "List one exact operator-approved project directory without recursion. Default and maximum 16 entries per page; pass next_after as after. No file contents.",
  },
  {
    name: PATCH_SYNTAX_TOOL,
    actions: ["patch.syntax"],
    gate: "patchSyntax",
    parameters: SecondaryPatchSyntaxParameters,
    description:
      PATCH_SYNTAX_DESCRIPTION +
      ` Secondary limits: ${MAX_SECONDARY_PATCH_BYTES} UTF-8 bytes of patch text and ${MAX_SECONDARY_PATCH_ARGUMENT_BYTES} bytes of JSON arguments.`,
  },
  {
    name: "harmony_preview_patch",
    actions: ["patch.apply"],
    gate: "scopedPatch",
    parameters: SecondaryPatchPreview,
    description:
      "Prepare one update to an existing exact permitted project file. Returns a revision, not the diff. No writes.",
  },
  {
    name: "harmony_apply_patch",
    actions: ["patch.apply"],
    gate: "scopedPatch",
    parameters: SecondaryPatchApply,
    description:
      "Request operator review and apply the exact pending revision from harmony_preview_patch. Only one application attempt; do not retry uncertainty.",
  },
  {
    name: "harmony_exec_command",
    actions: ["terminal.exec"],
    gate: "isolatedTerminal",
    isolation: true,
    parameters: SecondaryTerminal,
    description:
      "Request one preconfigured exact command in a private isolated terminal. No project files, network, stdin or background jobs. Requires operator review.",
  },
  {
    name: "harmony_read",
    actions: ["read"],
    gate: "liveRead",
    parameters: SecondaryReadParameters,
    description:
      "Read a permitted relative project text file (up to 4096 bytes). Live content requires operator review.",
  },
  {
    name: SCRATCH_TOOL,
    workerName: "scratch_files",
    actions: [],
    gate: "scratch",
    parameters: ScratchParameters,
    description:
      "Use private temporary text files for this assignment only. list needs no path; read, write and remove need an exact /tmp/harmony/ path; only write takes text. The whole tool argument object is limited to 2 KiB. No secrets, project files, shell or network. Nothing is automatically shared or saved when the assignment ends.",
  },
  {
    name: QUESTION_TOOL,
    workerName: SECONDARY_QUESTION_TOOL,
    actions: [QUESTION_ACTION],
    gate: "question",
    parameters: SecondaryQuestionParameters,
    description:
      "Pause for one private free-text operator answer. The answer is not authorization for any other effect.",
  },
] as const;

// Knowledge groups primary project tools and the secondary's distinct
// record operations without making either side an alias of the other.
export const projectKnowledgeTools = {
  primary: PROJECT_TOOLS.map((name) => ({
    name,
    actions: ["knowledge.read"] as const,
  })),
  secondary: [
    {
      name: SECONDARY_KNOWLEDGE_READ,
      gate: "knowledgeRead",
      parameters: ReadKnowledge,
      description:
        "Open an assigned record before working. For long bodies continue with next_offset. Read the entire latest record before updating; choose version=approved only for a plan baseline.",
    },
    {
      name: SECONDARY_KNOWLEDGE_WRITE,
      gate: "knowledgeWrite",
      parameters: WriteKnowledgeParameters,
      description:
        "Create with draft and no expected revision. Edit an owned record at its current revision. Prefer changes to preserve the rest: set title or task state, replace one uniquely matching substring with {before,after}, or append text. A full draft replacement requires reading the whole short record. Plans remain drafts.",
    },
  ],
} as const;

export const sharedAgentTools = definitions;
export type SharedSecondaryGate = (typeof definitions)[number]["gate"];
