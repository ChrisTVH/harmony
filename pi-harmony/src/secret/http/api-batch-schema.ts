import { Type, type Static } from "typebox";
import { ApiTarget, ApiValue, PublicField } from "./api-target.ts";

import { API_BATCH_STEPS } from "./api-limits.ts";

const Id = Type.String({ pattern: "^[a-z][a-z0-9-]{0,31}$" });
export const OutputRef = Type.Object(
  { from: Id, field: PublicField },
  { additionalProperties: false },
);
const Draft = Type.Object(
  {
    id: Id,
    binding: ApiTarget,
    label: Type.String({ minLength: 1, maxLength: 64 }),
  },
  { additionalProperties: false },
);
const BatchStep = Type.Object(
  {
    id: Id,
    profile: Id,
    operation: PublicField,
    values: Type.Record(PublicField, Type.Union([ApiValue, OutputRef]), {
      maxProperties: 16,
    }),
  },
  { additionalProperties: false },
);
export const ApiBatch = Type.Object(
  {
    profiles: Type.Optional(Type.Array(Draft, { maxItems: 4 })),
    steps: Type.Array(BatchStep, { minItems: 1, maxItems: API_BATCH_STEPS }),
  },
  { additionalProperties: false },
);
export type Batch = Static<typeof ApiBatch>;
export type Step = Static<typeof BatchStep>;
export type Profile = Static<typeof Draft>;
