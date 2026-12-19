import { instructionLines } from "./instructions.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import { createHash } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { reviewChoice } from "../interaction/review.ts";
import { skipMemoryForPrompt } from "./relevance.ts";
import {
  type CapturedPreference,
  type MemoryClient,
  type ReviewedPreference,
  type Slot,
  slot,
  supported,
} from "./client.ts";

export const MAX_MEMORY_DRAFT_BYTES = 16_384;
// Match complete first-person statements after an explicit remember request.
const Natural: ReadonlyMap<string, CapturedPreference> = new Map([
  ["i prefer brief responses", { slot: "detail", value: "brief" }],
  ["i prefer balanced responses", { slot: "detail", value: "balanced" }],
  ["i prefer detailed responses", { slot: "detail", value: "detailed" }],
  ["i prefer responses in spanish", { slot: "language", value: "es" }],
  ["i prefer responses in english", { slot: "language", value: "en" }],
  ["prefiero respuestas breves", { slot: "detail", value: "brief" }],
  ["prefiero respuestas equilibradas", { slot: "detail", value: "balanced" }],
  ["prefiero respuestas detalladas", { slot: "detail", value: "detailed" }],
  ["prefiero respuestas en español", { slot: "language", value: "es" }],
  ["prefiero respuestas en inglés", { slot: "language", value: "en" }],
  ["i prefer targeted tests", { slot: "test-scope", value: "targeted-tests" }],
  ["i prefer the full test suite", { slot: "test-scope", value: "full-suite" }],
  [
    "prefiero pruebas dirigidas",
    { slot: "test-scope", value: "targeted-tests" },
  ],
  [
    "prefiero la suite completa de pruebas",
    { slot: "test-scope", value: "full-suite" },
  ],
  [
    "i prefer blocking findings first",
    { slot: "review-order", value: "blocking-first" },
  ],
  [
    "i prefer file-by-file reviews",
    { slot: "review-order", value: "file-by-file" },
  ],
  [
    "prefiero ver primero los hallazgos bloqueantes",
    { slot: "review-order", value: "blocking-first" },
  ],
  [
    "prefiero revisiones archivo por archivo",
    { slot: "review-order", value: "file-by-file" },
  ],
  [
    "i prefer local documentation first",
    { slot: "reference-order", value: "local-first" },
  ],
  [
    "i prefer official documentation first",
    { slot: "reference-order", value: "official-first" },
  ],
  [
    "prefiero consultar primero la documentación local",
    { slot: "reference-order", value: "local-first" },
  ],
  [
    "prefiero consultar primero la documentación oficial",
    { slot: "reference-order", value: "official-first" },
  ],
]);

type NoticeLanguage = "en" | "es";
interface Extraction {
  preferences: CapturedPreference[];
  omitted: boolean;
  sensitiveNotice?: NoticeLanguage;
}

// These labels select a local notice only. Anything outside the closed
// preference catalogue remains unwritable, even when no label matches.
const SensitiveLabel =
  /^(?:(?:my|i have|mi|mis|tengo) +)?(?:health|medical(?: condition)?|salud|condicion medica|religion|religious beliefs|creencias religiosas|sexual[ -]orientation|orientacion sexual|ethnic[ -]origin|ethnicity|origen etnico|etnia|political[ -]beliefs|political views|creencias politicas|disability|discapacidad|finances|financial[ -]details|finanzas|datos financieros|income|ingresos|debt|deuda|deudas|balance|bank balance|saldo|saldos)(?![a-z0-9_-])/u;

function explicitSensitiveNotice(line: string): NoticeLanguage | undefined {
  const head = line
    .slice(0, 160)
    .normalize("NFD")
    .toLowerCase()
    .replace(/\p{M}/gu, "");
  const request = /^(remember|recuerda)(?:: *| +(?:(?:that|que) +)?)/u.exec(
    head,
  );
  if (!request || !SensitiveLabel.test(head.slice(request[0].length))) return;
  return request[1] === "recuerda" ? "es" : "en";
}

export function extractMemoryRequest(text: string): Extraction {
  return skipMemoryForPrompt(text)
    ? { preferences: [], omitted: false }
    : extract(text, false);
}

export function extractMemoryDraft(text: string): Extraction {
  return extract(text, true);
}

function extract(text: string, draft: boolean): Extraction {
  const candidates = new Map<Slot, string | null>();
  let omitted = false;
  let sensitiveNotice: NoticeLanguage | undefined;
  if (Buffer.byteLength(text) > MAX_MEMORY_DRAFT_BYTES)
    return { preferences: [], omitted };
  for (const line of instructionLines(text, "\0")) {
    if (!line.trim() || line.includes("\0") || /^[ \t>]/u.test(line)) continue;
    if (!draft && !/^(?:recuerda|remember)(?:[: ]|$)/iu.test(line)) continue;
    const notice = explicitSensitiveNotice(line);
    if (notice) {
      sensitiveNotice ??= notice;
      omitted = true;
      continue;
    }
    let candidate: CapturedPreference | undefined;
    if (line.length <= 120 && !/[\p{Cc}&&\p{ASCII}]/v.test(line)) {
      const normalized = line.trimEnd().normalize("NFC").toLowerCase();
      const pattern =
        /^(?:recuerda|remember): +([a-z-]+) *= *([a-z-]+)[.]?$/u.exec(
          normalized,
        );
      const key = pattern?.[1];
      const value = pattern?.[2];
      if (key && value && slot(key) && supported(key, value))
        candidate = { slot: key, value };
      else {
        const statement =
          /^(?:recuerda(?: que |: +)|remember(?: that |: +))(.+?)\.?$/u.exec(
            normalized,
          )?.[1];
        candidate = statement
          ? Natural.get(statement)
          : draft
            ? Natural.get(normalized.replace(/[.]$/u, ""))
            : undefined;
      }
    }
    if (!candidate) {
      omitted = true;
      continue;
    }
    const previous = candidates.get(candidate.slot);
    if (previous !== undefined && previous !== candidate.value) {
      candidates.set(candidate.slot, null);
      omitted = true;
    } else candidates.set(candidate.slot, candidate.value);
  }
  return {
    preferences: [...candidates].flatMap(([slot, value]) =>
      value === null ? [] : [{ slot, value }],
    ),
    omitted,
    ...(sensitiveNotice ? { sensitiveNotice } : {}),
  };
}

interface Prepared extends Extraction {
  hash: string;
  session: string;
  cwd: string;
}
interface Active extends Extraction {
  session: string;
  cwd: string;
  completed: boolean;
  lifetime: object;
}
const stamp = (text: string) => createHash("sha256").update(text).digest("hex");

export function registerMemoryCapture(
  pi: ExtensionAPI,
  client: MemoryClient,
  eligible: (ctx: ExtensionContext, bind?: boolean) => boolean,
  failure: (ctx: ExtensionContext, error: unknown) => void,
): void {
  const prepared = new WeakMap<object, Prepared>();
  const active = new WeakMap<object, Active>();
  const lifetimes = new WeakMap<object, object>();
  function invalidate(ctx: ExtensionContext) {
    const owner = ctx.sessionManager;
    prepared.delete(owner);
    active.delete(owner);
    lifetimes.delete(owner);
  }
  pi.on("session_start", (_event, ctx) => invalidate(ctx));
  pi.on("session_tree", (_event, ctx) => invalidate(ctx));
  pi.on("session_shutdown", (_event, ctx) => invalidate(ctx));
  pi.on("model_select", (_event, ctx) => invalidate(ctx));

  pi.on("input", (event, ctx) => {
    invalidate(ctx);
    // No source derived from tools, extensions, assistants, prompt imports, or another turn.
    if (
      (event.source !== "interactive" && event.source !== "rpc") ||
      !ctx.hasUI ||
      event.streamingBehavior !== undefined ||
      event.images?.length
    )
      return;
    const source = extractMemoryRequest(event.text);
    if (!source.preferences.length && !source.omitted) return;
    prepared.set(ctx.sessionManager, {
      ...source,
      session: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      hash: stamp(event.text),
    });
  });
  pi.on("before_agent_start", (event, ctx) => {
    const pending = prepared.get(ctx.sessionManager);
    invalidate(ctx);
    if (
      !pending ||
      event.messageType !== "user" ||
      !eligible(ctx, true) ||
      event.images?.length ||
      event.systemPromptOptions.forceSystemPrompt !== undefined ||
      pending.session !== ctx.sessionManager.getSessionId() ||
      pending.cwd !== ctx.cwd ||
      Buffer.byteLength(event.prompt) > MAX_MEMORY_DRAFT_BYTES ||
      stamp(event.prompt) !== pending.hash
    )
      return;
    const { preferences, omitted, sensitiveNotice, session, cwd } = pending;
    const lifetime = {};
    lifetimes.set(ctx.sessionManager, lifetime);
    active.set(ctx.sessionManager, {
      preferences,
      omitted,
      sensitiveNotice,
      session,
      cwd,
      completed: false,
      lifetime,
    });
  });
  pi.on("agent_before_settle", ({ outcome }, ctx) => {
    const pending = active.get(ctx.sessionManager);
    if (pending) pending.completed = outcome === "completed";
  });
  pi.on("agent_settled", async ({ aborted }, ctx) => {
    const pending = active.get(ctx.sessionManager);
    const manager = ctx.sessionManager;
    if (!pending) return;
    active.delete(manager);
    const leaf = manager.getLeafId();
    const current = () =>
      lifetimes.get(manager) === pending.lifetime &&
      eligible(ctx) &&
      ctx.sessionManager === manager &&
      pending.session === manager.getSessionId() &&
      pending.cwd === ctx.cwd &&
      leaf === manager.getLeafId();
    try {
      if (!aborted && pending.completed && current())
        await reviewCapture(ctx, client, pending, current, "conversation");
    } catch (error) {
      if (current()) failure(ctx, error);
    } finally {
      if (lifetimes.get(manager) === pending.lifetime)
        lifetimes.delete(manager);
    }
  });
}

export async function reviewCapture(
  ctx: ExtensionContext,
  client: MemoryClient,
  extraction: Extraction,
  current: () => boolean,
  source: "conversation" | "draft",
): Promise<void> {
  if (!current()) return;
  if (extraction.sensitiveNotice)
    notifyOperator(
      ctx.ui,
      extraction.sensitiveNotice === "es"
        ? "Los datos sensibles no se guardan en Memory."
        : "Sensitive details are not saved in Memory.",
      "info",
    );
  else if (extraction.omitted)
    notifyOperator(
      ctx.ui,
      "Memory saves only supported, unambiguous preferences, not sensitive details or requests to hide risks.",
      "info",
    );
  const proposed: ReviewedPreference[] = [];
  const lines: string[] = [];
  if (!current()) return;
  const existing = await client.inspectMany(
    extraction.preferences.map((item) => item.slot),
    ctx.signal,
  );
  if (!current()) return;
  for (const preference of extraction.preferences) {
    const previous = existing.get(preference.slot);
    if (previous?.value === preference.value) continue;
    proposed.push({ ...preference, expected: previous?.revision ?? null });
    lines.push(
      `[stated] ${preference.slot} = ${preference.value}`,
      `Previous: ${previous?.value ?? "(none)"}`,
    );
  }
  if (!current()) return;
  if (!proposed.length) {
    if (source === "draft" && !extraction.sensitiveNotice)
      notifyOperator(
        ctx.ui,
        "No new supported preferences in this draft.",
        "info",
      );
    return;
  }
  const local = source === "draft";
  const accepted = await reviewChoice(
    ctx,
    local
      ? "Save your stated preferences from this draft?"
      : "Remember these stated preferences?",
    [
      ...lines,
      local
        ? "Confirm these are your own preferences. The draft itself is discarded."
        : "Confirm these are your own preferences, not quoted material or a model suggestion. Only these values are saved.",
    ].join("\n"),
    local ? "Save my stated preferences" : "Save stated preferences",
    ctx.signal,
  );
  if (accepted !== "once" || !current()) return;
  const saved = await client.capture(proposed, ctx.signal, source);
  if (current())
    notifyOperator(
      ctx.ui,
      `Memory saved ${saved} stated ${saved === 1 ? "preference" : "preferences"}.`,
      "info",
    );
}
