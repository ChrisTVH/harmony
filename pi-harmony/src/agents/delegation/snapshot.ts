import { Type } from "typebox";

export const SnapshotFrame = Type.Object(
  { path: Type.String(), text: Type.String() },
  { additionalProperties: false },
);
