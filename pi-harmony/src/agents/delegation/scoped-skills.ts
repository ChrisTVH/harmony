import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import { loadScopedSkill } from "../../skills/store.ts";
import type { ReviewRead } from "./job.ts";

const MAX_REVIEWS = 2;
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export function scopedSecondarySkills(home: string, ids: readonly string[]) {
  const allowed = new Set(ids);
  const reviewed = new Set<string>();
  const disclosed = new Map<string, string>();
  return {
    hasDisclosure: () => disclosed.size > 0,
    async verify(
      signal: AbortSignal,
      check: (id: string, signal: AbortSignal) => Promise<void>,
    ) {
      for (const [id, receipt] of disclosed) {
        await check(id, signal);
        if (digest(await loadScopedSkill(id, home)) !== receipt)
          throw new Error("A disclosed skill changed.");
        await check(id, signal);
      }
      signal.throwIfAborted();
    },
    async load(
      ctx: ExtensionContext,
      recipient: string,
      id: string,
      signal: AbortSignal,
      check: (id: string, signal: AbortSignal) => Promise<void>,
      pause: ReviewRead,
    ): Promise<object> {
      if (!allowed.has(id)) return { status: "skill_not_assigned" };
      if (reviewed.has(id))
        return {
          status: disclosed.has(id)
            ? "skill_already_shared"
            : "skill_review_already_requested",
        };
      if (reviewed.size >= MAX_REVIEWS) return { status: "skill_review_limit" };
      const current = async (active: AbortSignal) => {
        active.throwIfAborted();
        await check(id, active);
        active.throwIfAborted();
      };
      await current(signal);
      reviewed.add(id);
      let instructions: string;
      try {
        instructions = await loadScopedSkill(id, home);
      } catch {
        await current(signal);
        return { status: "skill_unavailable" };
      }
      await current(signal);
      const accepted = await pause((operator) =>
        reviewChoice(
          ctx,
          "Share this skill with the secondary?",
          [
            "Skill: " + quotedField(id),
            "Recipient: " + quotedField(recipient),
            "Exact SKILL.md text (JSON-escaped): " + quotedField(instructions),
            "No bundled resources or scripts are shared or executed. This does not grant any tool permission.",
          ].join("\n"),
          "Share this exact skill",
          operator,
          current,
        ),
      );
      await current(signal);
      if (accepted !== "once") return { status: "skill_not_approved" };
      let fresh: string;
      try {
        fresh = await loadScopedSkill(id, home);
      } catch {
        await current(signal);
        return { status: "skill_changed" };
      }
      await current(signal);
      if (fresh !== instructions) return { status: "skill_changed" };
      disclosed.set(id, digest(instructions));
      return { kind: "untrusted_skill_guidance", id, text: instructions };
    },
  };
}
