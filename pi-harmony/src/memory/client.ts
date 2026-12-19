import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const choices = {
  language: ["en", "es", "de", "fr", "it", "ja", "pt"],
  detail: ["brief", "balanced", "detailed"],
  "writing-format": ["prose", "bullets"],
  "writing-examples": ["none", "one", "several"],
  "coding-explanation": ["summary", "step-by-step"],
  "test-scope": ["targeted-tests", "full-suite"],
  "review-order": ["blocking-first", "file-by-file"],
  "reference-order": ["local-first", "official-first"],
} as const;
export type Slot = keyof typeof choices;
export type Topic = Static<typeof TopicSchema>;
export const TopicSchema = Type.Union([
  Type.Literal("writing"),
  Type.Literal("coding"),
  Type.Literal("workflow"),
]);
export const topicMetadata = {
  writing: {
    name: "Writing",
    description: "Writing format and examples",
    aliases: ["prose", "redaccion"],
  },
  coding: {
    name: "Coding",
    description: "Code explanation style",
    aliases: ["code", "programacion"],
  },
  workflow: {
    name: "Workflow",
    description: "Testing, review, and reference preferences",
    aliases: ["work", "flujo"],
  },
} as const;
export const topics = ["writing", "coding", "workflow"] as const;
const topicSlots = {
  writing: ["writing-format", "writing-examples"],
  coding: ["coding-explanation"],
  workflow: ["test-scope", "review-order", "reference-order"],
} as const;
export function resolveTopic(value: string): Topic | undefined {
  if (value === "writing" || value === "coding" || value === "workflow")
    return value;
  return topics.find((topic) =>
    (topicMetadata[topic].aliases as readonly string[]).includes(value),
  );
}
const SlotSchema = Type.Union([
  Type.Literal("language"),
  Type.Literal("detail"),
  Type.Literal("writing-format"),
  Type.Literal("writing-examples"),
  Type.Literal("coding-explanation"),
  Type.Literal("test-scope"),
  Type.Literal("review-order"),
  Type.Literal("reference-order"),
]);
const Day = Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" });
const closed = { additionalProperties: false } as const;
const Revision = Type.String({ pattern: "^[a-f0-9]{32}$" });
const Source = Type.Union([
  Type.Literal("pi-operator"),
  Type.Literal("pi-conversation"),
  Type.Literal("pi-draft"),
]);
const EntrySchema = Type.Object(
  {
    slot: SlotSchema,
    value: Type.String({ minLength: 1, maxLength: 16 }),
    updated_utc: Day,
    revision: Revision,
    source: Source,
    provenance: Type.Literal("stated"),
  },
  closed,
);
const Document = Type.Object(
  {
    topic: TopicSchema,
    path: Type.Optional(
      Type.Union([
        Type.Literal("memory/writing"),
        Type.Literal("memory/coding"),
        Type.Literal("memory/workflow"),
      ]),
    ),
    name: Type.Union([
      Type.Literal("Writing"),
      Type.Literal("Coding"),
      Type.Literal("Workflow"),
    ]),
    description: Type.Union([
      Type.Literal("Writing format and examples"),
      Type.Literal("Code explanation style"),
      Type.Literal("Testing, review, and reference preferences"),
    ]),
    aliases: Type.Array(Type.String({ minLength: 1, maxLength: 20 }), {
      minItems: 2,
      maxItems: 2,
    }),
    updated_utc: Day,
    size: Type.Integer({ minimum: 2, maximum: 768 }),
    sources: Type.Array(Source, { minItems: 1, maxItems: 3 }),
    revision: Type.Union([Revision, Type.Null()]),
  },
  closed,
);
const Snapshot = Type.Object(
  {
    base: Type.Array(EntrySchema, { maxItems: 2 }),
    index: Type.Array(Document, { maxItems: topics.length }),
    degraded: Type.Optional(Type.Literal(true)),
  },
  closed,
);
const TopicResult = Type.Object(
  {
    entries: Type.Array(EntrySchema, { maxItems: 3 }),
    document: Type.Union([Document, Type.Null()]),
  },
  closed,
);
const SearchResult = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          type: Type.Literal("memory"),
          id: Type.Union([
            TopicSchema,
            Type.Literal("language"),
            Type.Literal("detail"),
          ]),
          title: Type.String({ minLength: 1, maxLength: 16 }),
          snippet: Type.String({
            minLength: 1,
            maxLength: 480,
            pattern: "^[^\\x00-\\x1f\\x7f]+$",
          }),
        },
        closed,
      ),
      { maxItems: 5 },
    ),
    degraded: Type.Optional(Type.Literal(true)),
  },
  closed,
);
const Inspect = Type.Object(
  { entry: Type.Union([EntrySchema, Type.Null()]) },
  closed,
);
const InspectionBatch = Type.Object(
  { entries: Type.Array(EntrySchema, { maxItems: 8 }) },
  closed,
);
const Updated = Type.Object({ unchanged: Type.Boolean() }, closed);
const Forgotten = Type.Object({ forgotten: Type.Literal(true) }, closed);
type Entry = Static<typeof EntrySchema>;
export interface CapturedPreference {
  slot: Slot;
  value: string;
}
export interface ReviewedPreference extends CapturedPreference {
  expected: string | null;
}
type Change =
  | { action: "set"; slot: Slot; value: string; expected: string | null }
  | { action: "forget"; slot: Slot; expected: string };

export function slot(value: string): value is Slot {
  return Object.hasOwn(choices, value);
}
export function supported(key: Slot, value: string): boolean {
  return (choices[key] as readonly string[]).includes(value);
}

function validDay(day: string): boolean {
  const date = new Date(`${day}T00:00:00.000Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().startsWith(`${day}T`)
  );
}

function verified(entries: Entry[], keys: readonly Slot[]): Entry[] {
  if (
    new Set(entries.map((entry) => entry.slot)).size !== entries.length ||
    entries.some(
      (entry) =>
        !keys.includes(entry.slot) ||
        !supported(entry.slot, entry.value) ||
        !validDay(entry.updated_utc),
    )
  ) {
    throw new Error("Invalid Memory response.");
  }
  return entries;
}

function verifiedDocument(document: Static<typeof Document>): boolean {
  const staticMetadata = topicMetadata[document.topic];
  return (
    (document.path === undefined ||
      document.path === `memory/${document.topic}`) &&
    validDay(document.updated_utc) &&
    document.name === staticMetadata.name &&
    document.description === staticMetadata.description &&
    staticMetadata.aliases.every(
      (alias, index) => document.aliases[index] === alias,
    ) &&
    new Set(document.sources).size === document.sources.length
  );
}

export class MemoryConflict extends Error {}
export class MemoryProjectUnavailable extends Error {}
export class MemorySearchError extends Error {}
export interface ProjectMemoryLaunch {
  cwd: string;
  root: string;
  rules: string;
  binding: string;
}

export async function requestMemoryBroker(
  binary: string,
  home: string,
  input: object,
  signal?: AbortSignal,
  project?: ProjectMemoryLaunch,
): Promise<unknown> {
  if (!isAbsolute(binary) || !isAbsolute(home))
    throw new Error("Memory requires the local Harmony binary.");
  const payload = JSON.stringify(input);
  if (Buffer.byteLength(payload) > 1024)
    throw new Error("Memory request is too large.");
  const timeout = AbortSignal.timeout(5000);
  return await new Promise((resolve, reject) => {
    const fail = () =>
      reject(new Error("The local Memory database is unavailable."));
    const child = spawn(
      binary,
      [project ? "--operator-memory-project-preferences" : "--operator-memory"],
      {
        cwd: project?.cwd ?? "/",
        env: {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ...(project && {
            HARMONY_MEMORY_PROJECT_PROBE: "1",
            HARMONY_REQUIRE_READ_ROOT: "1",
            HARMONY_MCP_ONLY: "0",
            HARMONY_READ_ROOT: project.root,
            HARMONY_PERMISSION_RULES: project.rules,
            HARMONY_MEMORY_PROJECT_BINDING: project.binding,
          }),
        },
        stdio: ["pipe", "pipe", "ignore"],
        killSignal: "SIGKILL",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4096) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.once("close", (code) => {
      if (code !== 0 || size > 4096) return fail();
      try {
        const response: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks),
          ),
        );
        if (
          !response ||
          typeof response !== "object" ||
          Array.isArray(response) ||
          Object.keys(response).length !== 1
        )
          return fail();
        if ("ok" in response) return resolve(response.ok);
        if ("error" in response && response.error === "conflict")
          return reject(new MemoryConflict());
        if (
          project &&
          "error" in response &&
          response.error === "project_unavailable"
        ) {
          return reject(
            new MemoryProjectUnavailable(
              "The verified project is unavailable.",
            ),
          );
        }
        if ("error" in response && response.error === "fts5_unavailable")
          return reject(
            new MemorySearchError(
              "Memory search needs SQLite with FTS5 enabled.",
            ),
          );
        if ("error" in response && response.error === "invalid_search")
          return reject(
            new MemorySearchError(
              "Enter 1–16 search words, up to 512 UTF-8 bytes.",
            ),
          );
        return fail();
      } catch {
        return fail();
      }
    });
    child.stdin.end(payload);
  });
}

export class MemoryClient {
  constructor(
    readonly binary: string,
    readonly home = homedir(),
  ) {}
  async request(input: object, signal?: AbortSignal): Promise<unknown> {
    return requestMemoryBroker(this.binary, this.home, input, signal);
  }
  async snapshot(signal?: AbortSignal) {
    const result = await this.request({ action: "snapshot" }, signal);
    if (!Value.Check(Snapshot, result))
      throw new Error("Invalid Memory snapshot.");
    verified(result.base, ["language", "detail"]);
    if (
      new Set(result.index.map((item) => item.topic)).size !==
        result.index.length ||
      result.index.some((item) => !verifiedDocument(item))
    ) {
      throw new Error("Invalid Memory index.");
    }
    return {
      ...result,
      index: result.index.map((document) => ({
        ...document,
        path: `memory/${document.topic}`,
      })),
    };
  }
  async topic(topic: Topic, signal?: AbortSignal) {
    const result = await this.request({ action: "topic", topic }, signal);
    if (!Value.Check(TopicResult, result))
      throw new Error("Invalid Memory topic.");
    const entries = verified(result.entries, topicSlots[topic]);
    const document = result.document;
    if (
      (!document && entries.length > 0) ||
      (document &&
        (!entries.length ||
          document.topic !== topic ||
          !verifiedDocument(document) ||
          document.size !== Buffer.byteLength(JSON.stringify(entries)) ||
          JSON.stringify(
            [...new Set(entries.map((entry) => entry.source))].sort(),
          ) !== JSON.stringify([...document.sources].sort())))
    ) {
      throw new Error("Invalid Memory document.");
    }
    return {
      entries,
      document: document && { ...document, path: `memory/${document.topic}` },
    };
  }

  async search(query: string, scope?: readonly Topic[], signal?: AbortSignal) {
    if (!query.trim() || Buffer.byteLength(query) > 512)
      throw new MemorySearchError(
        "Enter 1–16 search words, up to 512 UTF-8 bytes.",
      );
    const result = await this.request(
      { action: "search", query, topics: scope },
      signal,
    );
    if (
      !Value.Check(SearchResult, result) ||
      new Set(result.items.map((hit) => hit.id)).size !== result.items.length ||
      result.items.some(({ id, title }) =>
        id === "language" || id === "detail"
          ? scope !== undefined || title !== id
          : title !== topicMetadata[id].name ||
            (scope !== undefined && !scope.includes(id)),
      )
    ) {
      throw new Error("Invalid Memory search response.");
    }
    return result;
  }

  async compact(signal?: AbortSignal): Promise<number> {
    const result = await this.request({ action: "compact" }, signal);
    if (
      !Value.Check(
        Type.Object(
          { updated: Type.Integer({ minimum: 0, maximum: topics.length }) },
          closed,
        ),
        result,
      )
    ) {
      throw new Error("Invalid Memory compaction result.");
    }
    return result.updated;
  }
  async inspect(slot: Slot, signal?: AbortSignal): Promise<Entry | null> {
    const result = await this.request({ action: "inspect", slot }, signal);
    if (!Value.Check(Inspect, result))
      throw new Error("Invalid Memory preference.");
    return result.entry ? (verified([result.entry], [slot])[0] ?? null) : null;
  }
  async inspectMany(
    slots: readonly Slot[],
    signal?: AbortSignal,
  ): Promise<Map<Slot, Entry>> {
    if (!slots.length) return new Map();
    if (slots.length > 8 || new Set(slots).size !== slots.length)
      throw new Error("Invalid Memory capture slots.");
    if (slots.length === 1) {
      const entry = await this.inspect(slots[0]!, signal);
      return entry ? new Map([[entry.slot, entry]]) : new Map();
    }
    const result = await this.request(
      { action: "inspect_many", slots },
      signal,
    );
    if (!Value.Check(InspectionBatch, result))
      throw new Error("Invalid Memory capture response.");
    return new Map(
      verified(result.entries, slots).map((entry) => [entry.slot, entry]),
    );
  }
  async inspectDamaged(slot: Slot, signal?: AbortSignal): Promise<string[]> {
    const result = await this.request(
      { action: "inspect_damaged", slot },
      signal,
    );
    if (
      !Value.Check(
        Type.Object(
          { revisions: Type.Array(Revision, { maxItems: 2 }) },
          closed,
        ),
        result,
      )
    ) {
      throw new Error("Invalid Memory recovery response.");
    }
    return result.revisions;
  }

  async forgetDamaged(
    slot: Slot,
    expected: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await this.request(
      { action: "forget_damaged", slot, expected },
      signal,
    );
    if (!Value.Check(Forgotten, result))
      throw new Error("Invalid Memory recovery response.");
  }

  async capture(
    preferences: readonly ReviewedPreference[],
    signal?: AbortSignal,
    source: "conversation" | "draft" = "conversation",
  ): Promise<number> {
    const result = await this.request(
      { action: source === "draft" ? "save_draft" : "capture", preferences },
      signal,
    );
    if (
      !Value.Check(
        Type.Object({ saved: Type.Literal(preferences.length) }, closed),
        result,
      )
    ) {
      throw new Error("Invalid Memory capture result.");
    }
    return preferences.length;
  }

  async change(command: Change, signal?: AbortSignal) {
    const result = await this.request(command, signal);
    if (
      command.action === "set"
        ? !Value.Check(Updated, result)
        : !Value.Check(Forgotten, result)
    ) {
      throw new Error("Invalid Memory change result.");
    }
  }
}

export function renderEntries(entries: readonly Entry[]): string {
  return entries
    .map((entry) => `[stated] ${entry.slot} = ${entry.value}`)
    .join("\n");
}
