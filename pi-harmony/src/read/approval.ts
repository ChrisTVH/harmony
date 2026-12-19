import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StandingScopeSchema } from "../permissions/schema.ts";
import { realpathSync } from "node:fs";
import { HarmonyError } from "../transport/request.ts";
import type { JsonlSessionClient } from "../transport/session.ts";
import { quotedField as quotedReadField } from "../interaction/quote.ts";
export { quotedReadField };
import {
  decideStanding,
  saveStanding,
  standingEnabled,
} from "../permissions/operator.ts";
import { permissive } from "../preferences/operator.ts";
import { exactGrant } from "../permissions/store.ts";
import type { Destination } from "../interaction/delivery.ts";
import { directReview } from "../interaction/review.ts";
import { READ_INTERRUPTED } from "./external-diagnostics.ts";
import { RasterDetail } from "./schema.ts";

interface ReadRequest {
  path: string;
  view: "text" | "image";
  page?: number;
  detail?: RasterDetail;
  image_index?: number;
  offset?: number;
  limit?: number;
  line_byte_offset?: number;
}

const Review = Type.Object(
  {
    review_id: Type.String({ pattern: "^[0-9a-f]+-[0-9a-f]+-[0-9]+$" }),
    path: Type.String({ minLength: 1 }),
    workspace: Type.String({ minLength: 1 }),
    view: Type.Union([Type.Literal("text"), Type.Literal("image")]),
    offset: Type.Integer({ minimum: -16777216, maximum: 16777216 }),
    limit: Type.Integer({ minimum: 1, maximum: 2000 }),
    line_byte_offset: Type.Union([
      Type.Integer({ minimum: 0, maximum: 16777215 }),
      Type.Null(),
    ]),
    page: Type.Union([
      Type.Integer({ minimum: 1, maximum: 1000000 }),
      Type.Null(),
    ]),
    standing: Type.Optional(StandingScopeSchema),
    review_required: Type.Optional(Type.Boolean()),
    detail: Type.Optional(RasterDetail),
    image_index: Type.Optional(Type.Integer({ minimum: 1, maximum: 128 })),
    asset_name: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);
interface ReadRecipient {
  label: () => string;
  assertCurrent: () => void;
  destination?: Destination;
}
interface ReadResponse {
  result: unknown;
  active: AbortSignal;
}
type ReadOutcome =
  | (ReadResponse & { kind: "ordinary" })
  | (ReadResponse & {
      kind: "reviewed";
      reviewId: string;
      assetName?: string;
      remember?: () => void;
    });

export function parseReadReview(
  value: unknown,
  input: ReadRequest,
  workspace: string,
): Static<typeof Review> {
  const expected = input.path
    .split("/")
    .filter((part) => !!part && part !== ".")
    .join("/");
  if (
    !Value.Check(Review, value) ||
    value.path !== expected ||
    value.workspace !== workspace ||
    value.view !== input.view ||
    value.offset !== (input.offset ?? 1) ||
    value.limit !== (input.limit ?? 2_000) ||
    value.line_byte_offset !== (input.line_byte_offset ?? null) ||
    value.page !== (input.page ?? null) ||
    (value.view === "image" && value.standing !== undefined) ||
    value.detail !== input.detail ||
    value.image_index !== input.image_index ||
    (value.asset_name !== undefined) !== (input.image_index !== undefined)
  ) {
    throw new Error("The file review did not match the requested read.");
  }
  return value;
}

function timedRead(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** The host, not the model, may approve an exact pending read. */
export async function readWithApproval(
  client: JsonlSessionClient,
  input: ReadRequest,
  ctx: ExtensionContext,
  signal?: AbortSignal,
  recipient?: ReadRecipient,
  allowReview = true,
): Promise<ReadOutcome> {
  const visual = input.view === "image";
  if (visual && !recipient)
    throw new Error("Visual reads require a verified model recipient.");
  recipient?.assertCurrent();
  const initial = timedRead(signal);
  try {
    return {
      kind: "ordinary",
      result: await client.request("read.file", input, initial),
      active: initial,
    };
  } catch (error) {
    if (
      !(
        error instanceof HarmonyError && error.code === "permission_required"
      ) ||
      !ctx.hasUI ||
      !allowReview
    )
      throw error;
  }
  if (!recipient)
    throw new Error("An approved read requires a verified model recipient.");
  const preview = parseReadReview(
    await client.request("read.prepare", input, timedRead(signal)),
    input,
    realpathSync(ctx.cwd),
  );
  recipient?.assertCurrent();
  const grant =
    preview.review_required === false &&
    !visual &&
    recipient.destination &&
    standingEnabled(ctx, "remember_text_reads")
      ? exactGrant(
          preview.standing,
          ctx.cwd,
          "read.text",
          [
            preview.path,
            preview.offset,
            preview.limit,
            preview.line_byte_offset,
            preview.page,
            recipient.destination,
          ],
          JSON.stringify([
            preview.path,
            preview.offset,
            preview.limit,
            preview.line_byte_offset,
            preview.page,
            recipient.label(),
          ]),
        )
      : undefined;
  const leaf = ctx.sessionManager?.getLeafId();
  const shown = [
    `Workspace: ${quotedReadField(preview.workspace)}`,
    `File: ${quotedReadField(preview.path)}`,
    `Model: ${quotedReadField(recipient.label())}`,
    ...(visual
      ? [
          "Mode: visual attachment",
          ...(!preview.page
            ? [`If raster: ${preview.detail ?? "standard"} detail`]
            : []),
        ]
      : [`Line offset: ${preview.offset}; maximum lines: ${preview.limit}`]),
    ...(preview.line_byte_offset === null
      ? []
      : [`Line byte offset: ${preview.line_byte_offset}`]),
    ...(preview.page !== null
      ? [
          /\.(xlsx|pptx?)$/iu.test(input.path)
            ? `Document section: ${preview.page}`
            : `PDF page: ${preview.page}`,
        ]
      : ["If PDF: page 1 only"]),
    ...(preview.image_index !== undefined
      ? [
          `Embedded image: ${preview.image_index} (${quotedReadField(preview.asset_name ?? "")})`,
        ]
      : visual
        ? ["For Office packages, list image indices only."]
        : []),
    ...(grant
      ? [
          grant.label,
          "Always allows future text in this exact range, even if the file contents change.",
        ]
      : []),
  ].join("\n");
  const choice =
    preview.review_required === false && permissive(ctx, "read")
      ? "once"
      : await decideStanding(
          ctx,
          visual
            ? "Show this image to the selected model?"
            : "Send text from this exact file to the selected model?",
          shown,
          visual ? "Show this image once" : "Read this file once",
          "remember_text_reads",
          signal,
          grant,
          directReview(READ_INTERRUPTED),
        );
  if (!choice) {
    throw new Error(
      signal?.aborted || ctx.signal?.aborted
        ? READ_INTERRUPTED
        : "File read declined. No content was returned.",
    );
  }
  signal?.throwIfAborted();
  recipient?.assertCurrent();
  const active = timedRead(signal);
  const result = await client.request(
    "read.approve",
    { review_id: preview.review_id },
    active,
  );
  return {
    kind: "reviewed",
    result,
    active,
    reviewId: preview.review_id,
    assetName: preview.asset_name,
    remember:
      choice === "remember"
        ? () => {
            signal?.throwIfAborted();
            ctx.signal?.throwIfAborted();
            recipient.assertCurrent();
            if (ctx.sessionManager?.getLeafId() === leaf)
              saveStanding(ctx, "remember_text_reads", grant);
          }
        : undefined,
  };
}
