import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const Mode = Type.Union([Type.Literal("strict"), Type.Literal("permissive")]);
const Review = Type.Object(
  {
    read: Type.Boolean(),
    discovery: Type.Boolean(),
    patch: Type.Boolean(),
    terminal: Type.Boolean(),
    web: Type.Boolean(),
    secret: Type.Boolean(),
  },
  closed,
);
const Diagnostic = Type.Object(
  {
    code: Type.Union([
      Type.Literal("unsafe_location"),
      Type.Literal("io"),
      Type.Literal("size"),
      Type.Literal("encoding"),
      Type.Literal("toml"),
      Type.Literal("version"),
      Type.Literal("range"),
      Type.Literal("projects"),
      Type.Literal("backend"),
    ]),
    field: Type.Optional(
      Type.Union([
        Type.Literal("version"),
        Type.Literal("projects"),
        Type.Literal("tools.read.default_lines"),
        Type.Literal("tools.terminal.foreground_wait_ms"),
        Type.Literal("session_retention.delete_after_days"),
        Type.Literal("session_retention.archive_after_days"),
        Type.Literal("session_retention.startup_check_hours"),
        Type.Literal("knowledge_retention.max_archived_records"),
        Type.Literal("knowledge_retention.task_archive_after_days"),
        Type.Literal("knowledge_retention.draft_archive_after_days"),
        Type.Literal("knowledge_retention.purge_after_days"),
      ]),
    ),
    line: Type.Optional(Type.Integer({ minimum: 1, maximum: 16_385 })),
  },
  closed,
);
const Approvals = Type.Object(
  {
    mode: Mode,
    review: Review,
    low_risk: Type.Object(
      {
        remember_text_reads: Type.Boolean(),
        remember_directory_listings: Type.Boolean(),
        remember_questions: Type.Boolean(),
      },
      closed,
    ),
    moderate_risk: Type.Object(
      { confirm_ssh_listings: Type.Boolean() },
      closed,
    ),
    high_risk: Type.Object(
      {
        remember_http_approvals: Type.Boolean(),
        reuse_http_batch_review: Type.Optional(Type.Boolean()),
        remember_ssh_approvals: Type.Boolean(),
        remember_sudo_approvals: Type.Boolean(),
        remember_http_credentials: Type.Boolean(),
        confirm_ssh_commands: Type.Boolean(),
      },
      closed,
    ),
  },
  closed,
);

const Tools = Type.Object(
  {
    read: Type.Object(
      { default_lines: Type.Integer({ minimum: 1, maximum: 2000 }) },
      closed,
    ),
    terminal: Type.Object(
      {
        foreground_wait_ms: Type.Integer({ minimum: 0, maximum: 15_000 }),
        system_toolchain: Type.Optional(Type.Boolean()),
      },
      closed,
    ),
  },
  closed,
);
const Harness = Type.Object(
  {
    announce_instruction_reload: Type.Boolean(),
    announce_terminal_job_start: Type.Boolean(),
    show_sidebar: Type.Optional(Type.Boolean()),
  },
  closed,
);

const Features = Type.Object(
  { memory: Type.Boolean(), knowledge: Type.Boolean() },
  closed,
);
const SessionRetention = Type.Object(
  {
    auto_cleanup: Type.Boolean(),
    confirm_auto_cleanup: Type.Boolean(),
    notify_auto_deletion: Type.Boolean(),
    delete_after_days: Type.Integer({ minimum: 1, maximum: 3650 }),
    archive_after_days: Type.Integer({ minimum: 1, maximum: 3650 }),
    startup_check_hours: Type.Integer({ minimum: 0, maximum: 720 }),
  },
  closed,
);
export const RetentionDays = Type.Integer({ minimum: 1, maximum: 3650 });
export const KnowledgeArchiveLimit = Type.Integer({
  minimum: 1,
  maximum: 10_000,
});
const KnowledgeRetention = Type.Object(
  {
    max_archived_records: Type.Optional(KnowledgeArchiveLimit),
    task_archive_after_days: RetentionDays,
    draft_archive_after_days: RetentionDays,
    purge_after_days: RetentionDays,
  },
  closed,
);
const Preferences = Type.Object(
  {
    source: Type.Union([
      Type.Literal("file"),
      Type.Literal("defaults"),
      Type.Literal("invalid"),
    ]),
    approvals: Approvals,
    tools: Tools,
    harness: Harness,
    features: Type.Optional(Features),
    session_retention: Type.Optional(SessionRetention),
    knowledge_retention: Type.Optional(KnowledgeRetention),
    projects: Type.Array(
      Type.Object(
        {
          root: Type.String({ minLength: 1, maxLength: 512 }),
          mode: Type.Optional(Mode),
          review: Review,
          terminal_files: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
              maxItems: 16,
              uniqueItems: true,
            }),
          ),
        },
        closed,
      ),
      { maxItems: 16 },
    ),
    diagnostic: Type.Union([Diagnostic, Type.Null()]),
  },
  closed,
);

export type ApprovalMode = Static<typeof Mode>;
export type ReviewTool = keyof Static<typeof Review>;
const defaultReview: Static<typeof Review> = {
  read: false,
  discovery: false,
  patch: false,
  terminal: false,
  web: false,
  secret: false,
};
export type ApprovalPreferences = Static<typeof Approvals>;
export type ToolPreferences = Static<typeof Tools>;
export type HarnessPreferences = Static<typeof Harness>;
const defaultTools: ToolPreferences = {
  read: { default_lines: 2000 },
  terminal: { foreground_wait_ms: 5000, system_toolchain: false },
};
const defaultHarness: HarnessPreferences = {
  announce_instruction_reload: true,
  announce_terminal_job_start: true,
  show_sidebar: true,
};
export type FeaturePreferences = Static<typeof Features>;
export const disabledFeatures: FeaturePreferences = {
  memory: false,
  knowledge: false,
};
const defaultFeatures: FeaturePreferences = { memory: true, knowledge: true };
export type SessionRetentionPreferences = Static<typeof SessionRetention>;
const defaultRetention: SessionRetentionPreferences = {
  auto_cleanup: true,
  confirm_auto_cleanup: true,
  notify_auto_deletion: true,
  delete_after_days: 30,
  archive_after_days: 30,
  startup_check_hours: 24,
};
export type PreferenceSnapshot = Static<typeof Preferences> & {
  features: FeaturePreferences;
};

export const defaultApprovals: ApprovalPreferences = {
  mode: "permissive",
  review: defaultReview,
  low_risk: {
    remember_text_reads: true,
    remember_directory_listings: true,
    remember_questions: true,
  },
  moderate_risk: { confirm_ssh_listings: false },
  high_risk: {
    remember_http_approvals: true,
    reuse_http_batch_review: false,
    remember_ssh_approvals: true,
    remember_sudo_approvals: true,
    remember_http_credentials: true,
    confirm_ssh_commands: false,
  },
};

export const strictApprovals: ApprovalPreferences = {
  mode: "strict",
  review: defaultReview,
  low_risk: {
    remember_text_reads: false,
    remember_directory_listings: false,
    remember_questions: false,
  },
  moderate_risk: { confirm_ssh_listings: true },
  high_risk: {
    remember_http_approvals: false,
    reuse_http_batch_review: false,
    remember_ssh_approvals: false,
    remember_sudo_approvals: false,
    remember_http_credentials: false,
    confirm_ssh_commands: true,
  },
};

const defaultKnowledgeRetention = {
  max_archived_records: 2000,
  task_archive_after_days: 7,
  draft_archive_after_days: 30,
  purge_after_days: 30,
};

export const defaultSnapshot: PreferenceSnapshot = {
  source: "defaults",
  approvals: defaultApprovals,
  tools: defaultTools,
  harness: defaultHarness,
  features: defaultFeatures,
  session_retention: defaultRetention,
  knowledge_retention: defaultKnowledgeRetention,
  projects: [],
  diagnostic: null,
};

export function parsePreferences(value: unknown): PreferenceSnapshot {
  if (!Value.Check(Preferences, value) || value.source === "invalid") {
    const diagnosis = Value.Check(Preferences, value) ? value.diagnostic : null;
    return {
      ...defaultSnapshot,
      source: "invalid",
      approvals: strictApprovals,
      features: disabledFeatures,
      diagnostic: diagnosis ?? { code: "backend" },
    };
  }
  return value.source === "defaults"
    ? defaultSnapshot
    : {
        ...value,
        harness: { ...defaultHarness, ...value.harness },
        tools: {
          ...value.tools,
          terminal: { ...defaultTools.terminal, ...value.tools.terminal },
        },
        features: value.features ?? defaultFeatures,
      };
}
