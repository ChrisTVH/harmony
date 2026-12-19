import type { SessionMenu } from "./session-library.ts";
import type {
  ApprovalMode,
  PreferenceSnapshot,
  ReviewTool,
} from "../../preferences/schema.ts";

type Setting = {
  field: string;
  label: string;
  range?: readonly [number, number];
  options?: readonly ApprovalMode[];
};
const bool = (field: string, label: string): Setting => ({ field, label });
const num = (
  field: string,
  label: string,
  min: number,
  max: number,
): Setting => ({ field, label, range: [min, max] });
const reviewTools: ReadonlyArray<readonly [ReviewTool, string]> = [
  ["read", "Read files"],
  ["discovery", "Directory listings"],
  ["patch", "Change project files"],
  ["terminal", "Terminal"],
  ["web", "Web search and fetch"],
  ["secret", "Secret operations"],
];
const groups: ReadonlyArray<readonly [string, readonly Setting[]]> = [
  [
    "Approvals",
    [
      {
        field: "approvals.mode",
        label: "Global approval mode",
        options: ["strict", "permissive"],
      },
      ...reviewTools.map(([key, label]) =>
        bool("approvals.review." + key, "Keep optional review: " + label),
      ),
    ],
  ],
  [
    "Remembering and review",
    [
      bool(
        "approvals.low_risk.remember_text_reads",
        "Remember text read approvals",
      ),
      bool(
        "approvals.low_risk.remember_directory_listings",
        "Remember directory listing approvals",
      ),
      bool(
        "approvals.low_risk.remember_questions",
        "Remember question approvals",
      ),
      bool(
        "approvals.moderate_risk.confirm_ssh_listings",
        "Confirm SSH listings",
      ),
      bool(
        "approvals.high_risk.remember_http_approvals",
        "Remember HTTP approvals",
      ),
      bool(
        "approvals.high_risk.reuse_http_batch_review",
        "Reuse HTTP batch reviews",
      ),
      bool(
        "approvals.high_risk.remember_ssh_approvals",
        "Remember SSH approvals",
      ),
      bool(
        "approvals.high_risk.remember_sudo_approvals",
        "Remember sudo approvals",
      ),
      bool(
        "approvals.high_risk.remember_http_credentials",
        "Remember HTTP credentials",
      ),
      bool("approvals.high_risk.confirm_ssh_commands", "Confirm SSH commands"),
    ],
  ],
  [
    "Tools",
    [
      num("tools.read.default_lines", "Default read lines", 1, 2_000),
      bool(
        "tools.terminal.system_toolchain",
        "System tools inside isolated Terminal (permissive only)",
      ),
      num(
        "tools.terminal.foreground_wait_ms",
        "Terminal foreground wait (ms)",
        0,
        15_000,
      ),
    ],
  ],
  [
    "Harness",
    [
      bool(
        "harness.announce_instruction_reload",
        "Announce instruction reloads",
      ),
      bool("harness.announce_terminal_job_start", "Announce terminal jobs"),
      bool("harness.show_sidebar", "Show sidebar on wide terminals"),
    ],
  ],
  [
    "Features",
    [
      bool("features.memory", "Memory availability"),
      bool("features.knowledge", "Knowledge availability"),
    ],
  ],
  [
    "Session retention",
    [
      bool("session_retention.auto_cleanup", "Automatic cleanup (on startup)"),
      bool(
        "session_retention.confirm_auto_cleanup",
        "Confirm automatic cleanup (on startup)",
      ),
      bool(
        "session_retention.notify_auto_deletion",
        "Notify on automatic deletion (on startup)",
      ),
      num(
        "session_retention.archive_after_days",
        "Archive after (days)",
        1,
        3_650,
      ),
      num(
        "session_retention.delete_after_days",
        "Delete archive after (days)",
        1,
        3_650,
      ),
      num(
        "session_retention.startup_check_hours",
        "Startup check interval (hours; 0 disables)",
        0,
        720,
      ),
    ],
  ],
  [
    "Knowledge retention",
    [
      num(
        "knowledge_retention.max_archived_records",
        "Maximum archived records",
        1,
        10_000,
      ),
      num(
        "knowledge_retention.task_archive_after_days",
        "Archive tasks after (days)",
        1,
        3_650,
      ),
      num(
        "knowledge_retention.draft_archive_after_days",
        "Archive draft plans after (days)",
        1,
        3_650,
      ),
      num(
        "knowledge_retention.purge_after_days",
        "Allow purge after (days)",
        1,
        3_650,
      ),
    ],
  ],
];

export type PreferenceMode = ApprovalMode | "inherit";
export type PreferenceValue = boolean | number | ApprovalMode;
export type PreferenceAction =
  | { mode: PreferenceMode }
  | {
      group: string;
      setting: Setting;
      before: PreferenceValue;
      after?: PreferenceValue;
    };

function getValue(
  snapshot: PreferenceSnapshot,
  field: string,
): PreferenceValue | undefined {
  let node: unknown = snapshot;
  for (const key of field.split(".")) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, key)) return;
    node = (node as Record<string, unknown>)[key];
  }
  if (
    typeof node === "boolean" ||
    typeof node === "number" ||
    node === "strict" ||
    node === "permissive"
  )
    return node;
}

export const showPreferenceValue = (value: PreferenceValue): string =>
  typeof value === "boolean" ? (value ? "On" : "Off") : String(value);

function groupMenu(
  name: string,
  settings: readonly Setting[],
  saved: PreferenceSnapshot,
): SessionMenu<PreferenceAction> {
  const rows: SessionMenu<PreferenceAction>["rows"][number][] = [];
  for (const setting of settings) {
    const before = getValue(saved, setting.field);
    if (before === undefined) continue;
    const detail = showPreferenceValue(before);
    if (setting.options) {
      rows.push({
        label: setting.label,
        detail,
        branch: {
          title: setting.label,
          rows: setting.options.map((after) => ({
            label: after,
            detail: after === before ? "Current" : undefined,
            value: { group: name, setting, before, after },
          })),
        },
      });
    } else
      rows.push({
        label: setting.label,
        detail,
        value: {
          group: name,
          setting,
          before,
          ...(typeof before === "boolean" ? { after: !before } : {}),
        },
      });
  }
  return { title: name, rows };
}

export function preferencesMenu(
  effective: ApprovalMode,
  mode: PreferenceMode,
  saved: PreferenceSnapshot | undefined,
  current?: { canSkipReview: (tool: ReviewTool) => boolean; source: string },
): SessionMenu<PreferenceAction> {
  const choices: PreferenceMode[] = ["inherit", "strict", "permissive"];
  const session: SessionMenu<PreferenceAction> = {
    title: "Approval mode · this session",
    rows: choices.map((value) => ({
      label: value,
      detail: value === mode ? "Current" : undefined,
      value: { mode: value },
    })),
  };
  const menus = saved
    ? (current ? groups.slice(0, 2) : groups).map(([title, fields]) =>
        groupMenu(title, fields, saved),
      )
    : [];
  return {
    title: current ? "Default permissions" : "Preferences",
    rows: [
      ...(current
        ? [
            {
              label: "Current behavior · this session",
              detail: effective + " (" + current.source + ")",
              branch: {
                title: "Current behavior",
                rows: [],
                body: [
                  "Approval mode: " + effective + " (" + current.source + ")",
                  ...reviewTools.map(
                    ([key, label]) =>
                      label +
                      ": " +
                      (current.canSkipReview(key)
                        ? "Optional review may be skipped"
                        : "Keep optional review"),
                  ),
                  "",
                  "Workspace limits, policy rules and mandatory reviews still apply.",
                ],
              },
            },
          ]
        : []),
      ...menus.map((menu) => ({
        label: menu.title,
        detail: "All projects",
        branch: menu,
      })),
      {
        label: session.title,
        detail: mode === "inherit" ? effective + " (inherited)" : effective,
        branch: session,
      },
    ],
    ...(saved
      ? {}
      : {
          body: [
            "Saved settings are unavailable. The session mode does not change the preferences file.",
          ],
        }),
  };
}
