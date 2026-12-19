import { Type } from "typebox";

export const SECONDARY_CODE_RESOURCE = "secondary";
export const SECONDARY_CODE_BYTES = 4096;
export const SecondaryCodeParameters = Type.Object(
  {
    code: Type.String({ minLength: 1, maxLength: SECONDARY_CODE_BYTES }),
  },
  { additionalProperties: false },
);
