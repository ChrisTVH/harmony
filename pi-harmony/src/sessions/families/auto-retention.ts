import type { SessionRetentionPreferences } from "../../preferences/schema.ts";
import {
  archiveFamily,
  familyArchiveAtQuota,
  reviewInactiveFamily,
  type FamilyReview,
} from "./retention.ts";
import type { RetentionActive } from "../retention/archive.ts";

const DAY = 86_400_000;

export interface FamilyAutoPlan {
  readonly archive?: FamilyReview;
  readonly quotaFull: boolean;
}

/** Ordinary retention discovers linked candidates but never handles their files itself. */
export async function planFamilyAutoRetention(
  home: string,
  cwd: string,
  active: RetentionActive,
  policy: SessionRetentionPreferences,
  now: number,
  candidates: readonly string[],
  current: () => boolean,
): Promise<FamilyAutoPlan> {
  if (!candidates.length || !current()) return { quotaFull: false };
  const full = await familyArchiveAtQuota(home);
  let quotaFull = false;
  for (const id of candidates) {
    if (!current()) break;
    const candidate = await reviewInactiveFamily(
      home,
      cwd,
      id,
      active,
      now - policy.archive_after_days * DAY,
      full,
    ).catch(() => undefined); // A foreign, unsettled, or unverifiable family remains untouched.
    if (candidate?.review && current())
      return { archive: candidate.review, quotaFull };
    quotaFull ||= candidate?.blockedByQuota === true;
  }
  return { quotaFull };
}

/** The existing writer gate and approved review are required. No automatic family purge. */
export function applyFamilyAutoRetention(
  home: string,
  active: RetentionActive,
  plan: FamilyAutoPlan,
  current: () => boolean,
) {
  return plan.archive
    ? archiveFamily(home, plan.archive, active, current)
    : undefined;
}
