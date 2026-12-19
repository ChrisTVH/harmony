import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AgentId } from "../definitions/definition.ts";
import { PermissionProfile } from "../definitions/permission-fields.ts";
import {
  secondaryWebResource,
  type SecondaryWebAction,
} from "./web-contract.ts";
import { McpResource, validMcpResources } from "./mcp-contract.ts";
import { exactSecondaryPath, exactSecondaryPngPath } from "./artifact.ts";

const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}(?![\s\S])/u;

export function isSecondaryModelId(model: string): boolean {
  return MODEL_ID.test(model);
}
const PathList = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
  maxItems: 32,
  uniqueItems: true,
});
const CommandList = Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), {
  maxItems: 8,
  uniqueItems: true,
});
const WebList = Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), {
  maxItems: 8,
  uniqueItems: true,
});
function webScope(
  action: SecondaryWebAction,
  values: readonly string[] = [],
): boolean {
  const normalized = values.map((value) => secondaryWebResource(action, value));
  return (
    normalized.every((value) => value !== undefined) &&
    new Set(normalized).size === values.length
  );
}
const Profile = Type.Object(
  {
    id: AgentId,
    files: PathList,
    live_read: Type.Optional(Type.Boolean()),
    visual_path: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    saved_knowledge: Type.Optional(Type.Boolean()),
    code_mode: Type.Optional(Type.Boolean()),
    mcp_resources: Type.Optional(Type.Array(McpResource, { maxItems: 8 })),
    mcp_list: Type.Optional(Type.Boolean()),
    web_urls: Type.Optional(WebList),
    web_queries: Type.Optional(WebList),
    skill_ids: Type.Optional(
      Type.Array(AgentId, { maxItems: 16, uniqueItems: true }),
    ),
    patch_targets: Type.Optional(PathList),
    terminal_commands: Type.Optional(CommandList),
    list_directories: Type.Optional(PathList),
    search_directories: Type.Optional(PathList),
    question: Type.Boolean(),
    permission_profile: Type.Optional(PermissionProfile),
    proposal_targets: Type.Optional(PathList),
    review: Type.Optional(Type.Boolean()),
    json_check: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
const ProfileList = Type.Array(Profile, { minItems: 1, maxItems: 16 });
type Profile = Static<typeof Profile>;
export interface Selection {
  profiles: readonly Profile[];
}

export function secondarySelection(
  raw: string | undefined,
): Selection | undefined {
  if (raw === undefined || Buffer.byteLength(raw) > 16 * 1024) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !Value.Check(ProfileList, value) ||
      new Set(value.map((profile) => profile.id)).size !== value.length ||
      value.some(
        (profile) =>
          [
            ...profile.files,
            ...(profile.proposal_targets ?? []),
            ...(profile.patch_targets ?? []),
          ].some((path) => !exactSecondaryPath(path)) ||
          (profile.visual_path !== undefined &&
            !exactSecondaryPngPath(profile.visual_path)) ||
          !validMcpResources(profile.mcp_resources) ||
          !webScope("web.fetch", profile.web_urls) ||
          !webScope("web.search", profile.web_queries) ||
          (profile.terminal_commands ?? []).some(
            (command) =>
              !command.trim() ||
              Buffer.byteLength(command) > 1024 ||
              /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command),
          ) ||
          (profile.list_directories ?? []).some(
            (path) => path !== "." && !exactSecondaryPath(path),
          ) ||
          (profile.search_directories ?? []).some(
            (path) =>
              path !== "." &&
              (!exactSecondaryPath(path) ||
                path.split("/").some((part) => part.startsWith("."))),
          ),
      )
    )
      return;
    return { profiles: value };
  } catch {
    return;
  }
}

export function selectSecondary(
  selection: Selection,
  id: string | undefined,
  requested: readonly string[],
  capability?:
    { kind: "propose"; targets: readonly string[] } | { kind: "review" },
  jsonCheck = false,
): {
  id: string;
  question: boolean;
  permission_profile?: string;
  livePaths?: readonly string[];
  visualPath?: string;
  savedKnowledge?: true;
  codeMode?: true;
  mcpResources?: readonly McpResource[];
  mcpList?: true;
  skillIds?: readonly string[];
  webUrls?: readonly string[];
  webQueries?: readonly string[];
  patchTargets?: readonly string[];
  terminalCommands?: readonly string[];
  listDirectories?: readonly string[];
  searchDirectories?: readonly string[];
} {
  const profile = selection.profiles.find((candidate) => candidate.id === id);
  if (
    profile &&
    requested.every((path) => profile.files.includes(path)) &&
    (!jsonCheck || profile.json_check === true) &&
    (!capability ||
      (capability.kind === "review"
        ? profile.review === true
        : capability.targets.length > 0 &&
          capability.targets.every(
            (path) => profile.proposal_targets?.includes(path) === true,
          )))
  ) {
    return {
      id: profile.id,
      question: profile.question,
      ...(profile.patch_targets?.length
        ? { patchTargets: profile.patch_targets }
        : {}),
      ...(profile.terminal_commands?.length
        ? { terminalCommands: profile.terminal_commands }
        : {}),
      ...(profile.web_urls?.length
        ? {
            webUrls: profile.web_urls.map((value) =>
              secondaryWebResource("web.fetch", value)!,
            ),
          }
        : {}),
      ...(profile.web_queries?.length
        ? {
            webQueries: profile.web_queries.map((value) =>
              secondaryWebResource("web.search", value)!,
            ),
          }
        : {}),
      ...(profile.skill_ids?.length ? { skillIds: profile.skill_ids } : {}),
      ...(profile.mcp_resources?.length
        ? {
            mcpResources: profile.mcp_resources,
            ...(profile.mcp_list === true && { mcpList: true as const }),
          }
        : {}),
      ...(profile.code_mode === true ? { codeMode: true as const } : {}),
      ...(profile.saved_knowledge === true
        ? { savedKnowledge: true as const }
        : {}),
      ...(profile.visual_path !== undefined
        ? { visualPath: profile.visual_path }
        : {}),
      ...(profile.live_read === true && profile.files.length
        ? { livePaths: profile.files }
        : {}),
      ...(profile.list_directories?.length
        ? { listDirectories: profile.list_directories }
        : {}),
      ...(profile.search_directories?.length
        ? { searchDirectories: profile.search_directories }
        : {}),
      ...(profile.permission_profile === undefined
        ? {}
        : { permission_profile: profile.permission_profile }),
    };
  }
  throw new Error("The secondary profile or requested files are not allowed.");
}

export interface SecondaryRoute {
  url: string;
  model?: string;
  label: string;
  bearer?: string;
}

export interface Endpoint extends SecondaryRoute {
  model: string;
}

export function secondaryEndpoint(env?: NodeJS.ProcessEnv): Endpoint;
export function secondaryEndpoint(
  env: NodeJS.ProcessEnv,
  allowUnsetModel: true,
): SecondaryRoute;
export function secondaryEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  allowUnsetModel = false,
): SecondaryRoute {
  const endpoint = env.HARMONY_SECONDARY_ENDPOINT;
  const model = env.HARMONY_SECONDARY_MODEL;
  const bearer = env.HARMONY_SECONDARY_TOKEN;
  if (
    !endpoint ||
    endpoint.length > 1024 ||
    (!allowUnsetModel && !model) ||
    (model !== undefined && !isSecondaryModelId(model)) ||
    (bearer !== undefined && !/^[!-~]{1,4096}$/u.test(bearer))
  ) {
    throw new Error(
      allowUnsetModel
        ? "Configure a valid dedicated secondary endpoint in the launcher."
        : "Configure a dedicated secondary endpoint and model in the launcher.",
    );
  }
  const url = new URL(endpoint);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/chat/completions")
  ) {
    throw new Error(
      "Use an HTTPS chat completions endpoint or an explicit IPv4 loopback endpoint.",
    );
  }
  return {
    url: url.href,
    ...(model === undefined ? {} : { model }),
    label: url.origin + url.pathname,
    ...(bearer ? { bearer } : {}),
  };
}

export function sameSecondaryEndpoint(
  left: SecondaryRoute,
  right: SecondaryRoute,
): boolean {
  return (
    left.url === right.url &&
    left.model === right.model &&
    left.bearer === right.bearer
  );
}
