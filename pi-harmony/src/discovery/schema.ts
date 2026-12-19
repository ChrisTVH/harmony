import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StandingScopeSchema } from "../permissions/schema.ts";

const closed = { additionalProperties: false } as const;
const Count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const Limit = Type.Integer({ minimum: 1, maximum: 500 });
const Name = Type.String({ minLength: 1, maxLength: 255 });
const Path = Type.String({ minLength: 1, maxLength: 4096 });
const Cursor = Type.Union([Name, Type.Null()]);
export const LIST_TOOL = "harmony_ls";
export const ListParameters = Type.Object(
  {
    path: Type.Optional(Type.String({ maxLength: 4096 })),
    after: Type.Optional(
      Type.String({
        maxLength: 255,
        description: "Continue after this name, from next_after.",
      }),
    ),
    limit: Type.Optional(Limit),
  },
  closed,
);
export type ListRequest = Static<typeof ListParameters>;
export interface SearchScope {
  path?: string;
  limit?: number;
  context?: number;
}

const Review = Type.Object(
  {
    review_id: Type.String({ pattern: "^[0-9a-f]+-[0-9a-f]+-[0-9]+$" }),
    path: Path,
    workspace: Type.String({ minLength: 1 }),
    limit: Limit,
    after: Cursor,
    standing: Type.Optional(StandingScopeSchema),
    review_required: Type.Optional(Type.Boolean()),
  },
  closed,
);
const Listing = Type.Object(
  {
    path: Path,
    next_after: Cursor,
    skipped_non_utf8: Count,
    entries: Type.Array(
      Type.Object(
        {
          name: Name,
          kind: Type.Union([
            Type.Literal("file"),
            Type.Literal("directory"),
            Type.Literal("symlink"),
            Type.Literal("other"),
          ]),
        },
        closed,
      ),
      { maxItems: 500 },
    ),
  },
  closed,
);
const SearchLimits = {
  truncated: Type.Boolean(),
  truncation_reason: Type.Optional(
    Type.Union([
      Type.Literal("result_limit"),
      Type.Literal("response_bytes"),
      Type.Literal("scan_bytes"),
      Type.Literal("entry_limit"),
      Type.Literal("depth_limit"),
      Type.Literal("deadline"),
    ]),
  ),
};
const Find = Type.Object(
  {
    paths: Type.Array(Path, { maxItems: 500 }),
    ...SearchLimits,
  },
  closed,
);
const LineFields = { text: Type.String(), line_truncated: Type.Boolean() };
const Line = Type.Object(LineFields, closed);
const Snippet = Type.Union([
  Type.Object(
    { text: Type.String(), line_truncated: Type.Literal(false) },
    closed,
  ),
  Type.Object(
    {
      text: Type.String(),
      line_truncated: Type.Literal(true),
      excerpt_byte_offset: Count,
      match_start_byte: Count,
      match_end_byte: Count,
    },
    closed,
  ),
]);
const Grep = Type.Object(
  {
    matches: Type.Array(
      Type.Object(
        {
          path: Path,
          line: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          match: Snippet,
          before: Type.Array(Line, { maxItems: 5 }),
          after: Type.Array(Line, { maxItems: 5 }),
        },
        closed,
      ),
      { maxItems: 500 },
    ),
    skipped_files: Count,
    ...SearchLimits,
  },
  closed,
);

type ListingResult = Static<typeof Listing>;
type SearchResult = Static<typeof Find> | Static<typeof Grep>;
export type SearchOperation = "fs.find" | "fs.grep";

function normalized(path?: string): string {
  return (
    (path ?? ".")
      .split("/")
      .filter((part) => part !== "" && part !== ".")
      .join("/") || "."
  );
}

function validName(name: string): boolean {
  return (
    name !== "." &&
    name !== ".." &&
    name.toLowerCase() !== ".git" &&
    !name.includes("/") &&
    !name.includes("\0") &&
    Buffer.byteLength(name, "utf8") <= 255
  );
}

function validPath(path: string): boolean {
  return (
    path === "." ||
    (Buffer.byteLength(path, "utf8") <= 4096 &&
      path.split("/").every((name) => name && validName(name)))
  );
}

export function parseListReview(
  value: unknown,
  input: ListRequest,
  workspace: string,
): Static<typeof Review> {
  if (
    !Value.Check(Review, value) ||
    !validPath(value.path) ||
    value.path !== normalized(input.path) ||
    value.workspace !== workspace ||
    value.limit !== (input.limit ?? 100) ||
    value.after !== (input.after ?? null) ||
    (value.after !== null && !validName(value.after))
  ) {
    throw new Error(
      "The listing review did not match the requested directory page.",
    );
  }
  return value;
}

export function parseListing(
  value: unknown,
  input: ListRequest,
): ListingResult {
  if (
    !Value.Check(Listing, value) ||
    !validPath(value.path) ||
    value.path !== normalized(input.path) ||
    value.entries.length > (input.limit ?? 100)
  )
    throw new Error(
      "Harmony returned a different directory page than requested.",
    );
  let previous =
    input.after === undefined ? undefined : Buffer.from(input.after, "utf8");
  for (const entry of value.entries) {
    const name = Buffer.from(entry.name, "utf8");
    if (
      !validName(entry.name) ||
      (previous && Buffer.compare(previous, name) >= 0)
    ) {
      throw new Error("Invalid Harmony directory entry order.");
    }
    previous = name;
  }
  if (
    value.next_after !== null &&
    value.next_after !== value.entries.at(-1)?.name
  ) {
    throw new Error("Invalid Harmony directory cursor.");
  }
  return value;
}

function validMatchExcerpt(
  match: Extract<Static<typeof Snippet>, { line_truncated: true }>,
): boolean {
  const bytes = Buffer.from(match.text, "utf8");
  const start = match.match_start_byte - match.excerpt_byte_offset;
  return (
    start >= 0 &&
    match.match_start_byte <= match.match_end_byte &&
    (start < bytes.length
      ? ((bytes[start] ?? 0) & 0xc0) !== 0x80
      : start === bytes.length &&
        match.match_start_byte === match.match_end_byte)
  );
}

export function parseSearch(
  operation: SearchOperation,
  value: unknown,
  input: SearchScope,
): SearchResult {
  const root = normalized(input.path);
  const within = (path: string): boolean =>
    path !== "." &&
    validPath(path) &&
    (root === "." || path === root || path.startsWith(root + "/"));
  const limit = input.limit ?? 100;
  switch (operation) {
    case "fs.find":
      if (
        Value.Check(Find, value) &&
        (value.truncated || !value.truncation_reason) &&
        value.truncation_reason !== "scan_bytes" &&
        value.paths.length <= limit &&
        value.paths.every(within)
      )
        return value;
      throw new Error("Invalid Harmony find result.");
    case "fs.grep": {
      const context = input.context ?? 0;
      if (
        Value.Check(Grep, value) &&
        (value.truncated || !value.truncation_reason) &&
        value.matches.length <= limit &&
        value.matches.every(
          ({ path, before, after, match }) =>
            within(path) &&
            before.length <= context &&
            after.length <= context &&
            (!match.line_truncated || validMatchExcerpt(match)),
        )
      )
        return value;
      throw new Error("Invalid Harmony grep result.");
    }
  }
}
