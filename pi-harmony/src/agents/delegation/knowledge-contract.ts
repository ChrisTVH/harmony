import { Type, type Static } from "typebox";

export const SECONDARY_KNOWLEDGE_READ = "read_project_knowledge";
export const SECONDARY_KNOWLEDGE_WRITE = "write_project_knowledge";

const closed = { additionalProperties: false };
const Resource = Type.String({
  pattern: "^(note|task|plan):[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])",
});
const Id = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])" });
export const KnowledgeRevisionId = Type.String({
  pattern: "^[a-f0-9]{32}(?![\\s\\S])",
});
const RecordSet = Type.Array(Resource, { maxItems: 8, uniqueItems: true });
export const KnowledgeAssignment = Type.Object(
  {
    read: Type.Array(Resource, { minItems: 1, maxItems: 8, uniqueItems: true }),
    write: Type.Optional(RecordSet),
    revisions: Type.Optional(
      Type.Array(
        Type.Object(
          { resource: Resource, revision: KnowledgeRevisionId },
          closed,
        ),
        { minItems: 1, maxItems: 5 },
      ),
    ),
  },
  closed,
);
export type KnowledgeAssignment = Static<typeof KnowledgeAssignment>;

export const ReadKnowledge = Type.Object(
  {
    resource: Resource,
    version: Type.Optional(
      Type.Union([Type.Literal("latest"), Type.Literal("approved")]),
    ),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 200000 })),
  },
  closed,
);

const text = {
  title: Type.String({ minLength: 1, maxLength: 160 }),
  body: Type.String({ minLength: 1, maxLength: 1300 }),
};
const Draft = Type.Union([
  Type.Object(text, closed),
  Type.Object(
    {
      ...text,
      state: Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
        Type.Literal("cancelled"),
      ]),
      plan: Type.Optional(Type.Union([Type.Null(), Id])),
      dependencies: Type.Optional(
        Type.Array(Id, { maxItems: 7, uniqueItems: true }),
      ),
    },
    closed,
  ),
]);
const changes = Type.Object(
  {
    title: Type.Optional(text.title),
    state: Type.Optional(
      Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
        Type.Literal("cancelled"),
      ]),
    ),
    replace: Type.Optional(
      Type.Object(
        {
          before: Type.String({ minLength: 1, maxLength: 700 }),
          after: Type.String({ maxLength: 900 }),
        },
        closed,
      ),
    ),
    append: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
  },
  { ...closed, minProperties: 1 },
);
export const WriteKnowledge = Type.Union([
  Type.Object(
    {
      resource: Resource,
      draft: Draft,
      expected: Type.Optional(KnowledgeRevisionId),
    },
    closed,
  ),
  Type.Object(
    { resource: Resource, expected: KnowledgeRevisionId, changes },
    closed,
  ),
]);

// Function providers expect an object at the root; the host validates the
// exact mutually exclusive variants before accepting a response.
export const WriteKnowledgeParameters = Type.Object(
  {
    resource: Resource,
    expected: Type.Optional(KnowledgeRevisionId),
    draft: Type.Optional(Draft),
    changes: Type.Optional(changes),
  },
  closed,
);

export type KnowledgeCall =
  | { kind: "knowledge-read"; args: Static<typeof ReadKnowledge> }
  | { kind: "knowledge-write"; args: Static<typeof WriteKnowledge> };
