import {
  SECONDARY_FETCH_TOOL,
  SECONDARY_SEARCH_TOOL,
  SecondaryFetchParameters,
  SecondarySearchParameters,
  type SecondaryWebAction,
} from "./web-contract.ts";
import {
  SECONDARY_MCP_LIST_TOOL,
  SECONDARY_MCP_TOOL,
  SecondaryMcpListParameters,
  SecondaryMcpParameters,
  secondaryMcpResource,
} from "./mcp-contract.ts";
import { CODE_TOOL } from "../../codemode/policy.ts";
import {
  SECONDARY_CODE_BYTES,
  SecondaryCodeParameters,
} from "./code-contract.ts";
import {
  SECONDARY_QUESTION_TOOL,
  SecondaryQuestionParameters,
} from "../../questions/contract.ts";
import { SKILL_TOOL, SkillParameters } from "../../skills/contract.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isScratchInput, type ScratchInput } from "../../scratch/operations.ts";
import type { Endpoint } from "./config.ts";
import {
  PATCH_SYNTAX_TOOL,
  PatchSyntaxParameters,
} from "../../patch/syntax-contract.ts";
import {
  LIST_TOOL,
  ListParameters,
  type ListRequest,
} from "../../discovery/schema.ts";
import {
  FindParameters,
  GrepParameters,
  type FindRequest,
  type GrepRequest,
} from "./search.ts";
import { exactSecondaryPath } from "./artifact.ts";
import {
  ReadKnowledge,
  WriteKnowledge,
  SECONDARY_KNOWLEDGE_READ,
  SECONDARY_KNOWLEDGE_WRITE,
  type KnowledgeCall,
} from "./knowledge-contract.ts";
import type { SecondaryControls } from "./generation.ts";
import {
  sharedAgentTools,
  projectKnowledgeTools,
  SecondaryPatchPreview,
  SecondaryPatchApply,
  SecondaryTerminal,
  SecondaryReadParameters,
  MAX_SECONDARY_PATCH_BYTES,
  MAX_SECONDARY_PATCH_ARGUMENT_BYTES,
} from "../tool-catalogue.ts";
export {
  MAX_SECONDARY_PATCH_BYTES,
  MAX_SECONDARY_PATCH_ARGUMENT_BYTES,
} from "../tool-catalogue.ts";

const MAX_RESPONSE = 32 * 1024;
const MAX_REQUEST = 80 * 1024;
const MAX_TOOL_ARGUMENT_BYTES = 2048;
const Tool = Type.Object({
  id: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,96}$" }),
  type: Type.Literal("function"),
  function: Type.Object({
    name: Type.Union([
      Type.Literal(LIST_TOOL),
      Type.Literal("harmony_find"),
      Type.Literal("harmony_grep"),
      Type.Literal(PATCH_SYNTAX_TOOL),
      Type.Literal("harmony_read"),
      Type.Literal("read_snapshot"),
      Type.Literal(SECONDARY_QUESTION_TOOL),
      Type.Literal("check_snapshot_json"),
      Type.Literal(SECONDARY_KNOWLEDGE_READ),
      Type.Literal(SECONDARY_KNOWLEDGE_WRITE),
      Type.Literal("scratch_files"),
      Type.Literal("harmony_preview_patch"),
      Type.Literal("harmony_apply_patch"),
      Type.Literal("harmony_exec_command"),
      Type.Literal(SKILL_TOOL),
      Type.Literal(SECONDARY_FETCH_TOOL),
      Type.Literal(SECONDARY_SEARCH_TOOL),
      Type.Literal(CODE_TOOL),
      Type.Literal(SECONDARY_MCP_TOOL),
      Type.Literal(SECONDARY_MCP_LIST_TOOL),
    ]),
    arguments: Type.String({ maxLength: MAX_RESPONSE }),
  }),
});
const Response = Type.Object({
  model: Type.Optional(Type.String()),
  choices: Type.Tuple([
    Type.Object({
      finish_reason: Type.Union([
        Type.Literal("tool_calls"),
        Type.Literal("stop"),
      ]),
      message: Type.Object({
        role: Type.Literal("assistant"),
        content: Type.Union([Type.String({ maxLength: 8192 }), Type.Null()]),
        tool_calls: Type.Optional(Type.Tuple([Tool])),
      }),
    }),
  ]),
});
const SnapshotArgs = Type.Object(
  { index: Type.Integer({ minimum: 1, maximum: 4 }) },
  { additionalProperties: false },
);
const SharedTools = [
  ...sharedAgentTools,
  ...projectKnowledgeTools.secondary,
].map((tool) => ({
  type: "function",
  gate: tool.gate,
  function: {
    name: "workerName" in tool ? tool.workerName : tool.name,
    parameters: tool.parameters,
    description: tool.description,
  },
}));
const WorkerOnlyTools = [
  {
    type: "function",
    function: {
      name: "check_snapshot_json",
      description:
        "Validate one approved numbered JSON snapshot (at most 4,096 UTF-8 bytes and 32 levels of nesting). Returns a typed syntax result, not file content.",
      parameters: SnapshotArgs,
    },
  },
  {
    type: "function",
    function: {
      name: "read_snapshot",
      description:
        "Read a sealed input snapshot by its index, not a live file.",
      parameters: SnapshotArgs,
    },
  },
];

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name:
      | typeof LIST_TOOL
      | "harmony_find"
      | "harmony_grep"
      | typeof PATCH_SYNTAX_TOOL
      | "harmony_read"
      | "read_snapshot"
      | typeof SECONDARY_QUESTION_TOOL
      | "check_snapshot_json"
      | typeof SECONDARY_KNOWLEDGE_READ
      | typeof SECONDARY_KNOWLEDGE_WRITE
      | "scratch_files"
      | "harmony_preview_patch"
      | "harmony_apply_patch"
      | "harmony_exec_command"
      | typeof SKILL_TOOL
      | typeof SECONDARY_FETCH_TOOL
      | typeof SECONDARY_SEARCH_TOOL
      | typeof CODE_TOOL
      | typeof SECONDARY_MCP_TOOL
      | typeof SECONDARY_MCP_LIST_TOOL;
    arguments: string;
  };
}
export type Message =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: null; tool_calls: [ToolCall] }
  | { role: "tool"; tool_call_id: string; content: string };
export type Reply =
  | { kind: "answer"; text: string }
  | { kind: "read" | "json-check"; call: ToolCall; index: number }
  | { kind: "question"; call: ToolCall; question: string }
  | { kind: "live-read"; call: ToolCall; path: string }
  | { kind: "list"; call: ToolCall; args: ListRequest }
  | { kind: "find"; call: ToolCall; args: FindRequest }
  | { kind: "grep"; call: ToolCall; args: GrepRequest }
  | { kind: "patch-syntax"; call: ToolCall; patchText: string }
  | { kind: "patch-syntax-limit"; call: ToolCall }
  | {
      kind: "scoped-patch";
      call: ToolCall;
      args: { patchText: string } | { revision: string };
    }
  | { kind: "mcp-list"; call: ToolCall; server: string }
  | { kind: "mcp-resource"; call: ToolCall; server: string; uri: string }
  | { kind: "code"; call: ToolCall; code: string }
  | {
      kind: "web";
      call: ToolCall;
      action: SecondaryWebAction;
      resource: string;
    }
  | { kind: "skill"; call: ToolCall; id: string }
  | { kind: "isolated-terminal"; call: ToolCall; command: string }
  | (KnowledgeCall & { call: ToolCall })
  | { kind: "scratch"; call: ToolCall; args: ScratchInput };

export function parseReply(value: unknown, expectedModel?: string): Reply {
  if (!Value.Check(Response, value))
    throw new Error("Invalid secondary model response.");
  if (expectedModel !== undefined && value.model !== expectedModel) {
    throw new Error(
      "The secondary endpoint did not confirm the requested model.",
    );
  }
  const response = value.choices[0];
  const call = response.message.tool_calls?.[0];
  if (
    response.finish_reason === "stop" &&
    !call &&
    response.message.content?.trim()
  ) {
    const text = response.message.content;
    if (!text.includes("\0") && Buffer.byteLength(text) <= 8192)
      return { kind: "answer", text };
  }
  if (response.finish_reason !== "tool_calls" || !call)
    throw new Error("Invalid secondary completion.");
  const bytes = Buffer.byteLength(call.function.arguments);
  const oversizedPatch = (): Reply => ({
    kind: "patch-syntax-limit",
    call: { ...call, function: { ...call.function, arguments: "{}" } },
  });
  if (call.function.name === PATCH_SYNTAX_TOOL) {
    if (bytes > MAX_SECONDARY_PATCH_ARGUMENT_BYTES) return oversizedPatch();
    const args: unknown = JSON.parse(call.function.arguments);
    if (!Value.Check(PatchSyntaxParameters, args))
      throw new Error("Invalid secondary tool arguments.");
    if (Buffer.byteLength(args.patchText) > MAX_SECONDARY_PATCH_BYTES)
      return oversizedPatch();
    return { kind: "patch-syntax", call, patchText: args.patchText };
  }
  if (call.function.name === "harmony_preview_patch") {
    if (bytes > MAX_SECONDARY_PATCH_ARGUMENT_BYTES)
      throw new Error("Secondary Patch exceeds its argument budget.");
    const args: unknown = JSON.parse(call.function.arguments);
    if (
      !Value.Check(SecondaryPatchPreview, args) ||
      Buffer.byteLength(args.patchText) > MAX_SECONDARY_PATCH_BYTES
    ) {
      throw new Error("Invalid secondary Patch input.");
    }
    return { kind: "scoped-patch", call, args };
  }
  const largerArgs =
    call.function.name === SECONDARY_FETCH_TOOL ||
    call.function.name === SECONDARY_SEARCH_TOOL ||
    call.function.name === CODE_TOOL;
  if (
    bytes >
    (largerArgs ? MAX_SECONDARY_PATCH_ARGUMENT_BYTES : MAX_TOOL_ARGUMENT_BYTES)
  )
    throw new Error("Secondary tool arguments exceed their byte limit.");
  const args: unknown = JSON.parse(call.function.arguments);
  switch (call.function.name) {
    case SECONDARY_MCP_LIST_TOOL:
      if (Value.Check(SecondaryMcpListParameters, args))
        return { kind: "mcp-list", call, server: args.server };
      break;
    case SECONDARY_MCP_TOOL:
      if (
        Value.Check(SecondaryMcpParameters, args) &&
        secondaryMcpResource(args.server, args.uri)
      )
        return { kind: "mcp-resource", call, ...args };
      break;
    case CODE_TOOL:
      if (
        Value.Check(SecondaryCodeParameters, args) &&
        Buffer.byteLength(args.code) <= SECONDARY_CODE_BYTES
      ) {
        return { kind: "code", call, code: args.code };
      }
      break;
    case SECONDARY_FETCH_TOOL:
      if (Value.Check(SecondaryFetchParameters, args))
        return { kind: "web", call, action: "web.fetch", resource: args.url };
      break;
    case SECONDARY_SEARCH_TOOL:
      if (Value.Check(SecondarySearchParameters, args))
        return {
          kind: "web",
          call,
          action: "web.search",
          resource: args.query,
        };
      break;
    case SKILL_TOOL:
      if (Value.Check(SkillParameters, args))
        return { kind: "skill", call, id: args.id };
      break;
    case "harmony_apply_patch":
      if (Value.Check(SecondaryPatchApply, args))
        return { kind: "scoped-patch", call, args };
      break;
    case "harmony_exec_command":
      if (Value.Check(SecondaryTerminal, args))
        return { kind: "isolated-terminal", call, command: args.command };
      break;
    case "scratch_files":
      if (isScratchInput(args)) return { kind: "scratch", call, args };
      break;
    case SECONDARY_KNOWLEDGE_READ:
      if (Value.Check(ReadKnowledge, args))
        return { kind: "knowledge-read", call, args };
      break;
    case SECONDARY_KNOWLEDGE_WRITE:
      if (Value.Check(WriteKnowledge, args))
        return { kind: "knowledge-write", call, args };
      break;
    case "harmony_find":
      if (Value.Check(FindParameters, args))
        return { kind: "find", call, args };
      break;
    case "harmony_grep":
      if (Value.Check(GrepParameters, args))
        return { kind: "grep", call, args };
      break;
    case LIST_TOOL:
      if (Value.Check(ListParameters, args))
        return { kind: "list", call, args };
      break;
    case "harmony_read":
      if (
        Value.Check(SecondaryReadParameters, args) &&
        exactSecondaryPath(args.path)
      )
        return { kind: "live-read", call, path: args.path };
      break;
    case "read_snapshot":
      if (Value.Check(SnapshotArgs, args))
        return { kind: "read", call, index: args.index };
      break;
    case "check_snapshot_json":
      if (Value.Check(SnapshotArgs, args))
        return { kind: "json-check", call, index: args.index };
      break;
    case SECONDARY_QUESTION_TOOL:
      if (
        Value.Check(SecondaryQuestionParameters, args) &&
        args.question.trim() &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args.question)
      )
        return { kind: "question", call, question: args.question };
  }
  throw new Error("Invalid secondary tool arguments.");
}

async function boundedJson(response: globalThis.Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No secondary response body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        complete = true;
        break;
      }
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE)
        throw new Error("Secondary response exceeds its byte limit.");
      chunks.push(chunk.value);
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks, size),
  );
  return JSON.parse(text);
}

export interface AvailableTools {
  read: boolean;
  question: boolean;
  jsonCheck?: true;
  knowledgeRead?: true;
  knowledgeWrite?: true;
  scratch?: true;
  liveRead?: true;
  patchSyntax?: true;
  scopedPatch?: true;
  isolatedTerminal?: true;
  skill?: true;
  webFetch?: true;
  webSearch?: true;
  codeMode?: true;
  mcpResource?: true;
  mcpList?: true;
  list?: true;
  search?: true;
}

export function askSecondary(
  endpoint: Endpoint,
  messages: Message[],
  signal: AbortSignal,
  available: AvailableTools,
  controls?: SecondaryControls,
): Promise<Reply> {
  return requestSecondary(
    endpoint,
    messages,
    signal,
    available,
    controls,
    controls?.explicitModel !== undefined || controls?.thinking !== undefined,
  );
}

export type VerifiedSecondaryProvider = (
  endpoint: Endpoint,
  messages: Message[],
  signal: AbortSignal,
  available: AvailableTools,
  controls?: SecondaryControls,
  admit?: (bytes: number) => void,
) => Promise<Reply>;

// Direct jobs own their separately reviewed tool handlers. Indirect routes
// have an independent ceiling even if a caller constructs broader flags.
const indirectGates = {
  "code-model": {},
  "code-worker": { read: "read_snapshot", patchSyntax: PATCH_SYNTAX_TOOL },
  "pyramidal-report": { patchSyntax: PATCH_SYNTAX_TOOL },
  "pyramidal-knowledge": {
    knowledgeRead: SECONDARY_KNOWLEDGE_READ,
    knowledgeWrite: SECONDARY_KNOWLEDGE_WRITE,
  },
} as const satisfies Record<
  string,
  Partial<Record<keyof AvailableTools, string>>
>;
type IndirectRoute = keyof typeof indirectGates;

export function verifiedSecondaryFor(
  route: IndirectRoute,
): VerifiedSecondaryProvider {
  if (!Object.hasOwn(indirectGates, route))
    throw new Error("Unknown indirect secondary route.");
  const allowed: Readonly<Partial<Record<keyof AvailableTools, string>>> =
    indirectGates[route];
  return async (endpoint, messages, signal, available, controls, admit) => {
    signal.throwIfAborted();
    const scoped: AvailableTools = { read: false, question: false };
    const names = new Set<string>();
    for (const [gate, enabled] of Object.entries(available)) {
      if (enabled !== true) continue;
      const name = Object.hasOwn(allowed, gate)
        ? allowed[gate as keyof AvailableTools]
        : undefined;
      if (!name)
        throw new Error("A requested tool is outside this secondary route.");
      names.add(name);
      Object.assign(scoped, { [gate]: true });
    }
    return requestSecondary(
      endpoint,
      messages,
      signal,
      scoped,
      controls,
      true,
      admit,
      names,
    );
  };
}

/** An indirect route's projected catalogue must be an exact set, without duplicate declarations. */
export function assertIndirectToolNames(
  projected: readonly string[],
  expected: ReadonlySet<string>,
): void {
  const unique = new Set(projected);
  if (
    unique.size !== projected.length ||
    unique.size !== expected.size ||
    [...unique].some((name) => !expected.has(name))
  ) {
    throw new Error("The tool catalogue does not match this secondary route.");
  }
}

async function requestSecondary(
  endpoint: Endpoint,
  messages: Message[],
  signal: AbortSignal,
  available: AvailableTools,
  controls: SecondaryControls | undefined,
  verifyModel: boolean,
  admit?: (bytes: number) => void,
  exactNames?: ReadonlySet<string>,
): Promise<Reply> {
  // Writing depends on the worker being able to read the assigned
  // record. The owning route still verifies that it actually did so.
  if (available.knowledgeWrite === true && available.knowledgeRead !== true) {
    throw new Error("Secondary Knowledge writes require scoped reads.");
  }
  const tools = [
    ...SharedTools.filter(({ gate }) => available[gate] === true).map(
      ({ type, function: definition }) => ({ type, function: definition }),
    ),
    ...WorkerOnlyTools.filter(({ function: { name } }) => {
      switch (name) {
        case "read_snapshot":
          return available.read;
        case "check_snapshot_json":
          return available.jsonCheck === true;
        default:
          return false;
      }
    }),
  ];
  if (exactNames)
    assertIndirectToolNames(
      tools.map((tool) => tool.function.name),
      exactNames,
    );
  const body = JSON.stringify({
    model: endpoint.model,
    messages,
    ...(tools.length ? { tools, parallel_tool_calls: false } : {}),
    stream: false,
    [controls?.tokenField ?? "max_tokens"]: 2048,
    ...(controls?.temperature !== undefined
      ? { temperature: controls.temperature }
      : {}),
    ...(controls?.topP !== undefined ? { top_p: controls.topP } : {}),
    ...(controls?.reasoningEffort !== undefined
      ? { reasoning_effort: controls.reasoningEffort }
      : {}),
  });
  const value = await requestBoundedCompletion(endpoint, body, signal, admit);
  signal.throwIfAborted();
  const reply = parseReply(value, verifyModel ? endpoint.model : undefined);
  if (
    reply.kind !== "answer" &&
    !tools.some((tool) => tool.function.name === reply.call.function.name)
  ) {
    throw new Error(
      "The secondary requested a tool that was not offered for this turn.",
    );
  }
  return reply;
}

export async function requestBoundedCompletion(
  endpoint: Endpoint,
  body: string,
  signal: AbortSignal,
  admit?: (bytes: number) => void,
): Promise<unknown> {
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_REQUEST)
    throw new Error("Secondary context exceeds its byte limit.");
  signal.throwIfAborted();
  admit?.(bytes);
  signal.throwIfAborted();
  const response = await fetch(endpoint.url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(endpoint.bearer
        ? { Authorization: "Bearer " + endpoint.bearer }
        : {}),
    },
    body,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("The secondary endpoint rejected the request.");
  }
  const result = await boundedJson(response);
  signal.throwIfAborted();
  return result;
}
