import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const Positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const NonNegative = Type.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
});
const NullablePositive = Type.Union([Positive, Type.Null()]);
const Pdf = {
  page: Positive,
  page_count: Positive,
  next_page: NullablePositive,
};
interface PdfPosition {
  page: number;
  page_count: number;
  next_page: number | null;
}

function validPdfPosition(value: PdfPosition): boolean {
  return (
    value.page <= value.page_count &&
    value.next_page === (value.page < value.page_count ? value.page + 1 : null)
  );
}

const Fragment = Type.Object(
  {
    line: Positive,
    bytes: Positive,
    excerpt: Type.String({ minLength: 1 }),
    line_byte_offset: NonNegative,
    next_line_byte_offset: NullablePositive,
  },
  closed,
);
const TextFields = {
  offset: Positive,
  content: Type.String(),
  next: NullablePositive,
  oversized: Type.Union([Fragment, Type.Null()]),
};
const SectionedFormat = Type.Union([
  Type.Literal("ppt"),
  Type.Literal("pptx"),
  Type.Literal("xlsx"),
]);
const PlainOfficeFormat = Type.Union([
  Type.Literal("doc"),
  Type.Literal("rtf"),
  Type.Literal("odt"),
  Type.Literal("csv"),
  Type.Literal("xls"),
]);
const Text = Type.Union([
  Type.Object({ kind: Type.Literal("text"), ...TextFields }, closed),
  Type.Object({ kind: Type.Literal("docx_text"), ...TextFields }, closed),
  Type.Object(
    { kind: Type.Literal("pdf_text"), ...TextFields, ...Pdf },
    closed,
  ),
  Type.Object(
    {
      kind: Type.Literal("document_text"),
      format: PlainOfficeFormat,
      ...TextFields,
    },
    closed,
  ),
  Type.Object(
    {
      kind: Type.Literal("document_text"),
      format: SectionedFormat,
      ...TextFields,
      ...Pdf,
    },
    closed,
  ),
]);
export type TextPage = Static<typeof Text>;
interface TextPosition {
  offset?: number;
  limit?: number;
  line_byte_offset?: number;
  page?: number;
}

export function parseTextPage(value: unknown, input: TextPosition): TextPage {
  if (!Value.Check(Text, value)) throw new Error("Invalid Harmony text page.");
  if ("page" in value) {
    if (!validPdfPosition(value) || value.page !== (input.page ?? 1)) {
      throw new Error(
        value.kind === "pdf_text"
          ? "Harmony returned a different PDF page than requested."
          : "Harmony returned a different document section than requested.",
      );
    }
  } else if (input.page !== undefined)
    throw new Error(
      "Harmony returned a non-paginated result for a document section request.",
    );
  const start = input.offset ?? 1;
  const count = value.content
    ? value.content.split("\n").length - Number(value.content.endsWith("\n"))
    : 0;
  const part = value.oversized;
  const next = value.offset + (part ? 1 : count);
  if (
    (start > 0 && value.offset !== start) ||
    count > (input.limit ?? 2000) ||
    Buffer.byteLength(value.content, "utf8") > 8192 ||
    (value.next !== null &&
      (!Number.isSafeInteger(next) ||
        next <= value.offset ||
        value.next !== next)) ||
    (!part && input.line_byte_offset !== undefined)
  )
    throw new Error("Invalid Harmony text page.");
  if (part) {
    const length = Buffer.byteLength(part.excerpt, "utf8");
    const end = part.line_byte_offset + length;
    if (
      value.content ||
      part.line !== value.offset ||
      part.line_byte_offset !== (input.line_byte_offset ?? 0) ||
      length > 8192 ||
      end > part.bytes ||
      part.next_line_byte_offset !== (end < part.bytes ? end : null)
    ) {
      throw new Error("Invalid Harmony text fragment.");
    }
  }
  return value;
}

export const IMAGE_CHUNK = 45 * 1024;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const ImageFields = {
  kind: Type.Literal("image"),
  revision: Type.String({
    pattern: "^([a-f0-9]+:){6}[a-f0-9]+(:[a-f0-9]{64})?$",
  }),
  total_bytes: Type.Integer({ minimum: 1, maximum: MAX_IMAGE_BYTES }),
  byte_offset: NonNegative,
  next_byte_offset: NullablePositive,
  data: Type.String({ minLength: 1 }),
};
export const RasterDetail = Type.Union([
  Type.Literal("standard"),
  Type.Literal("high"),
]);
export type RasterDetail = Static<typeof RasterDetail>;
const RasterMime = Type.Union([
  Type.Literal("image/png"),
  Type.Literal("image/jpeg"),
  Type.Literal("image/gif"),
  Type.Literal("image/webp"),
]);
const Raster = Type.Object(
  {
    source_width: Type.Integer({ minimum: 1, maximum: 8192 }),
    source_height: Type.Integer({ minimum: 1, maximum: 8192 }),
    width: Type.Integer({ minimum: 1, maximum: 1600 }),
    height: Type.Integer({ minimum: 1, maximum: 1600 }),
    detail: RasterDetail,
  },
  closed,
);
export type RasterInfo = Static<typeof Raster>;
const EmbeddedFormat = Type.Union([
  Type.Literal("docx"),
  Type.Literal("odt"),
  Type.Literal("pptx"),
  Type.Literal("xlsx"),
]);
const ImageIndex = Type.Integer({ minimum: 1, maximum: 128 });
const AssetName = Type.String({ minLength: 1, maxLength: 512 });
const Embedded = Type.Object(
  {
    format: EmbeddedFormat,
    index: ImageIndex,
    name: AssetName,
    count: ImageIndex,
  },
  closed,
);
const Catalog = Type.Object(
  {
    kind: Type.Literal("document_images"),
    format: EmbeddedFormat,
    images: Type.Array(
      Type.Object({ index: ImageIndex, name: AssetName }, closed),
      { maxItems: 128 },
    ),
  },
  closed,
);
export function parseImageCatalog(
  value: unknown,
): Static<typeof Catalog> | undefined {
  if (
    Value.Check(Catalog, value) &&
    value.images.every((entry, index) => entry.index === index + 1)
  )
    return value;
}

const Image = Type.Union([
  Type.Object(
    {
      ...ImageFields,
      source_mime: RasterMime,
      mime: Type.Union([Type.Literal("image/png"), Type.Literal("image/jpeg")]),
      raster: Raster,
      embedded: Type.Optional(Embedded),
    },
    closed,
  ),
  Type.Object(
    {
      ...ImageFields,
      source_mime: Type.Literal("image/svg+xml"),
      mime: Type.Literal("image/png"),
    },
    closed,
  ),
  Type.Object(
    {
      ...ImageFields,
      source_mime: Type.Literal("application/pdf"),
      mime: Type.Literal("image/png"),
      ...Pdf,
    },
    closed,
  ),
]);
export type ImagePage = Static<typeof Image>;

export function parseImagePage(
  value: unknown,
  requestedPage?: number,
  detail?: RasterDetail,
  index?: number,
  reviewedAssetName?: string,
): ImagePage {
  if (!Value.Check(Image, value))
    throw new Error("Invalid Harmony image page.");
  if (value.source_mime === "application/pdf") {
    if (!validPdfPosition(value) || value.page !== (requestedPage ?? 1)) {
      throw new Error("Harmony returned a different PDF page than requested.");
    }
  } else if (requestedPage !== undefined)
    throw new Error("Harmony returned a non-PDF image for a PDF page request.");
  const embedded = "embedded" in value ? value.embedded : undefined;
  if (
    embedded?.index !== index ||
    (embedded && embedded.index > embedded.count) ||
    (reviewedAssetName !== undefined && embedded?.name !== reviewedAssetName)
  ) {
    throw new Error(
      "Harmony returned a different embedded image than requested.",
    );
  }
  if ("raster" in value) {
    const {
      source_width,
      source_height,
      width,
      height,
      detail: prepared,
    } = value.raster;
    const edge = prepared === "high" ? 1600 : 960;
    if (
      prepared !== (detail ?? "standard") ||
      source_width * source_height > 12_000_000 ||
      width > edge ||
      height > edge ||
      value.mime !==
        (value.source_mime === "image/jpeg" ? "image/jpeg" : "image/png")
    ) {
      throw new Error("Invalid Harmony raster preparation.");
    }
  } else if (detail !== undefined)
    throw new Error(
      "Harmony returned a non-raster result for a raster detail request.",
    );
  return value;
}
