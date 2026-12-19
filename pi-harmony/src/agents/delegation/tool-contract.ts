import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { KnowledgeAssignment } from "./knowledge-contract.ts";
import { AgentId } from "../definitions/definition.ts";
import {
  SecondarySessionId,
  SecondarySessionTitle,
} from "../../sessions/children/rounds.ts";

export const SECONDARY_TOOL = "harmony_delegate";

const JobId = Type.String({ pattern: "^[a-f0-9-]{36}$" });
const CandidateId = Type.String({ pattern: "^[a-f0-9]{64}$" });
const Targets = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
  minItems: 1,
  maxItems: 16,
  uniqueItems: true,
});

const JsonIndices = Type.Array(Type.Integer({ minimum: 1, maximum: 4 }), {
  minItems: 1,
  maxItems: 4,
  uniqueItems: true,
});
const Prompt = Type.String({ minLength: 1, maxLength: 2048 });
const Start = Type.Object(
  {
    action: Type.Literal("start"),
    agent: Type.Optional(AgentId),
    session_id: Type.Optional(SecondarySessionId),
    session_title: Type.Optional(SecondarySessionTitle),
    proposal_targets: Type.Optional(Targets),
    candidate_id: Type.Optional(CandidateId),
    json_check_snapshots: Type.Optional(JsonIndices),
    json_read_snapshots: Type.Optional(JsonIndices),
    task: Type.Optional(Prompt),
    prompt: Type.Optional(Prompt),
    ephemeral: Type.Optional(Type.Literal(true)),
    recover_interrupted: Type.Optional(Type.Literal(true)),
    knowledge: Type.Optional(KnowledgeAssignment),
    files: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
        maxItems: 4,
        uniqueItems: true,
      }),
    ),
  },
  { additionalProperties: false },
);
const Follow = Type.Object(
  {
    action: Type.Union([
      Type.Literal("wait"),
      Type.Literal("resume"),
      Type.Literal("cancel"),
    ]),
    job_id: JobId,
  },
  { additionalProperties: false },
);
const Catalog = Type.Object(
  { action: Type.Literal("catalog") },
  { additionalProperties: false },
);
export const Parameters = Type.Object(
  {
    action: Type.Union([
      Catalog.properties.action,
      Type.Literal("start"),
      Type.Literal("wait"),
      Type.Literal("resume"),
      Type.Literal("cancel"),
    ]),
    task: Start.properties.task,
    prompt: Start.properties.prompt,
    ephemeral: Start.properties.ephemeral,
    recover_interrupted: Start.properties.recover_interrupted,
    agent: Start.properties.agent,
    session_id: Start.properties.session_id,
    session_title: Start.properties.session_title,
    proposal_targets: Start.properties.proposal_targets,
    candidate_id: Start.properties.candidate_id,
    json_check_snapshots: Start.properties.json_check_snapshots,
    json_read_snapshots: Start.properties.json_read_snapshots,
    files: Start.properties.files,
    knowledge: Start.properties.knowledge,
    job_id: Type.Optional(JobId),
  },
  { additionalProperties: false },
);
export const PublicState = Type.Object(
  {
    job_id: JobId,
    session_id: Type.Optional(SecondarySessionId),
    status: Type.Union([
      Type.Literal("ready"),
      Type.Literal("awaiting_operator"),
      Type.Literal("cancelled"),
    ]),
    next_action: Type.Optional(
      Type.Union([Type.Literal("wait"), Type.Literal("resume"), Type.Null()]),
    ),
  },
  { additionalProperties: false },
);
export const CandidateState = Type.Object(
  {
    job_id: JobId,
    status: Type.Literal("proposal_ready"),
    candidate_id: CandidateId,
  },
  { additionalProperties: false },
);

export function parseSecondaryInput(
  input: unknown,
):
  | Static<typeof Catalog>
  | (Static<typeof Start> & { task: string })
  | Static<typeof Follow> {
  if (Value.Check(Catalog, input) || Value.Check(Follow, input)) return input;
  if (
    Value.Check(Start, input) &&
    (input.prompt === undefined) !== (input.task === undefined)
  ) {
    if (
      input.task !== undefined &&
      (input.session_id !== undefined || input.session_title !== undefined)
    ) {
      throw new Error(
        "Only prompt can open or resume a saved child. Snapshot tasks are ephemeral.",
      );
    }
    const message = input.prompt ?? input.task!;
    if (
      message.trim() &&
      !message.includes("\0") &&
      Buffer.byteLength(message) <= 2048 &&
      (input.recover_interrupted !== true ||
        (input.prompt !== undefined &&
          input.session_id !== undefined &&
          input.ephemeral !== true)) &&
      (input.ephemeral !== true ||
        (input.prompt !== undefined &&
          input.session_title === undefined &&
          input.session_id === undefined)) &&
      (input.prompt === undefined ||
        (input.files === undefined &&
          input.proposal_targets === undefined &&
          input.candidate_id === undefined &&
          input.json_check_snapshots === undefined &&
          input.json_read_snapshots === undefined))
    ) {
      return { ...input, task: message };
    }
  }
  throw new Error(
    "Start requires a plain prompt or a legacy task, not both. Snapshots and proposals use task; saved read-only Knowledge uses prompt.",
  );
}
