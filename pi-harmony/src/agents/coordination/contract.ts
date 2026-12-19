import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AgentId } from "../definitions/definition.ts";
import { PermissionProfile } from "../definitions/permission-fields.ts";
import { KnowledgeAssignment } from "../delegation/knowledge-contract.ts";
import { exactSecondaryPath } from "../delegation/artifact.ts";

export const ORCHESTRATION_TOOL = "harmony_primary_child";
export const SOLITARY_CALL_REQUIRED =
  "Retry the Harmony interaction as a single top-level tool call.";
const FileList = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
  maxItems: 4,
  uniqueItems: true,
});
const Route = {
  id: AgentId,
  profile: PermissionProfile,
  model: Type.String({ minLength: 1, maxLength: 128 }),
  url: Type.String({ minLength: 1, maxLength: 1024 }),
};
const Worker = Type.Object(
  { ...Route, patch_syntax: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);
const Config = Type.Object(
  {
    ...Route,
    files: FileList,
    patch_syntax: Type.Optional(Type.Boolean()),
    secondary: Type.Optional(Worker),
  },
  { additionalProperties: false },
);
export type ChildConfig = Static<typeof Config>;
export type WorkerConfig = Static<typeof Worker>;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const JobId = Type.String({ pattern: UUID.source });
export const isJobId = (value: string): boolean => UUID.test(value);
export const ReportReceipt = Type.Object(
  { harmony_primary_delivery: JobId },
  { additionalProperties: false },
);
export const OrchestrationArgs = Type.Union([
  Type.Object(
    {
      action: Type.Literal("open"),
      task: Type.String({ minLength: 1, maxLength: 2048 }),
      files: FileList,
      knowledge: Type.Optional(
        Type.Object(
          {
            target: Type.Union([
              Type.Literal("child"),
              Type.Literal("secondary"),
            ]),
            scope: KnowledgeAssignment,
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { action: Type.Literal("list") },
    { additionalProperties: false },
  ),
  Type.Object(
    { action: Type.Literal("follow"), id: JobId },
    { additionalProperties: false },
  ),
  Type.Object(
    { action: Type.Literal("stop"), id: JobId },
    { additionalProperties: false },
  ),
]);
export const StatusReceipt = Type.Object(
  { harmony_primary_status: Type.Literal(true) },
  { additionalProperties: false },
);

export function pilotChild(raw: string | undefined): ChildConfig | undefined {
  if (!raw || Buffer.byteLength(raw) > 4096) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Value.Check(Config, parsed) || !parsed.files.every(exactSecondaryPath))
      return undefined;
    const url = loopback(parsed.url);
    if (parsed.secondary === undefined) return { ...parsed, url };
    const worker = parsed.secondary;
    const route = loopback(worker.url);
    if (
      worker.id === parsed.id ||
      worker.profile === parsed.profile ||
      route === url
    )
      return undefined;
    return { ...parsed, url, secondary: { ...worker, url: route } };
  } catch {
    return undefined;
  }
}

function loopback(raw: string): string {
  const url = new URL(raw);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/chat/completions")
  ) {
    throw new Error(
      "The pilot requires an explicit loopback completion route.",
    );
  }
  return url.href;
}
