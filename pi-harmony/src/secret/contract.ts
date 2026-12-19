import { Type, type Static } from "typebox";
import { ApiTarget } from "./http/api-target.ts";
import { ApiBatch } from "./http/api-batch-schema.ts";

export const SECRET_TOOL = "harmony_secret";
export const SECRET_SOLITARY_CALL_REQUIRED =
  "No calls ran. Send one top-level harmony_secret call with no siblings. For several HTTP requests, use one api-batch; otherwise send one api-request per assistant response.";
export const PROBE_DESTINATION = "local-probe";
export const SSH_DESTINATION = "ssh-auth";
export const SSH_EXEC = "ssh-exec";
export const SSH_LIST = "ssh-list-directories";
export const SSH_CLOSE = "ssh-close";
export const PROBE_FLAG = "--operator-secret-probe";
export const SAMPLE = "harmony-fixture-v1";
export const SecretParameters = Type.Object(
  {
    consumer: Type.Union([
      Type.Literal("sudo-processes"),
      Type.Literal("api-catalog"),
      Type.Literal("api-request"),
      Type.Literal("api-batch"),
      Type.Literal(PROBE_DESTINATION),
      Type.Literal(SSH_DESTINATION),
      Type.Literal(SSH_EXEC),
      Type.Literal(SSH_LIST),
      Type.Literal(SSH_CLOSE),
    ]),
    apiTarget: Type.Optional(ApiTarget),
    batch: Type.Optional(ApiBatch),
    apiBody: Type.Optional(Type.String({ minLength: 2, maxLength: 2048 })),
    commands: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 120 }), {
        minItems: 1,
        maxItems: 8,
        uniqueItems: true,
      }),
    ),
    command: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    destination: Type.Optional(
      Type.Object(
        {
          endpoint: Type.String({ minLength: 3, maxLength: 52 }),
          user: Type.String({ minLength: 1, maxLength: 64 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type SecretInput = Static<typeof SecretParameters>;
