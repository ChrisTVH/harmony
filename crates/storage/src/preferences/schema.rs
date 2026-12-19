//! Preferences schema, defaults and bounded validation.
use serde::{Deserialize, Serialize};
use std::path::Path;

use super::diagnostic::PreferenceDiagnostic;

const VERSION: u16 = 1;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preferences {
    version: u16,
    #[serde(default)]
    pub approvals: Approvals,
    #[serde(default)]
    pub tools: Tools,
    #[serde(default)]
    pub harness: Harness,
    #[serde(default)]
    pub features: Features,
    #[serde(default)]
    pub session_retention: SessionRetention,
    #[serde(default)]
    pub knowledge_retention: KnowledgeRetention,
    #[serde(default)]
    pub projects: Vec<ProjectPreferences>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            version: VERSION,
            approvals: Approvals::default(),
            tools: Tools::default(),
            harness: Harness::default(),
            features: Features::default(),
            session_retention: SessionRetention::default(),
            knowledge_retention: KnowledgeRetention::default(),
            projects: Vec::new(),
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Features {
    pub memory: bool,
    pub knowledge: bool,
}

impl Default for Features {
    fn default() -> Self {
        Self {
            memory: true,
            knowledge: true,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct SessionRetention {
    pub auto_cleanup: bool,
    pub confirm_auto_cleanup: bool,
    pub notify_auto_deletion: bool,
    pub delete_after_days: u16,
    pub archive_after_days: u16,
    pub startup_check_hours: u16,
}

impl Default for SessionRetention {
    fn default() -> Self {
        Self {
            auto_cleanup: true,
            confirm_auto_cleanup: true,
            notify_auto_deletion: true,
            delete_after_days: 30,
            archive_after_days: 30,
            startup_check_hours: 24,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct KnowledgeRetention {
    pub max_archived_records: u16,
    pub task_archive_after_days: u16,
    pub draft_archive_after_days: u16,
    pub purge_after_days: u16,
}

impl Default for KnowledgeRetention {
    fn default() -> Self {
        Self {
            max_archived_records: 2_000,
            task_archive_after_days: 7,
            draft_archive_after_days: 30,
            purge_after_days: 30,
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    Strict,
    #[default]
    Permissive,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Approvals {
    pub mode: ApprovalMode,
    pub review: ReviewPreferences,
    pub low_risk: LowRisk,
    pub moderate_risk: ModerateRisk,
    pub high_risk: HighRisk,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ReviewPreferences {
    pub read: bool,
    pub discovery: bool,
    pub patch: bool,
    pub terminal: bool,
    pub web: bool,
    pub secret: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectPreferences {
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<ApprovalMode>,
    #[serde(default)]
    pub review: ReviewPreferences,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_files: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct LowRisk {
    pub remember_text_reads: bool,
    pub remember_directory_listings: bool,
    pub remember_questions: bool,
}

impl Default for LowRisk {
    fn default() -> Self {
        Self {
            remember_text_reads: true,
            remember_directory_listings: true,
            remember_questions: true,
        }
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ModerateRisk {
    pub confirm_ssh_listings: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct HighRisk {
    pub remember_http_approvals: bool,
    pub reuse_http_batch_review: bool,
    pub remember_ssh_approvals: bool,
    pub remember_sudo_approvals: bool,
    pub remember_http_credentials: bool,
    pub confirm_ssh_commands: bool,
}

impl Default for HighRisk {
    fn default() -> Self {
        Self {
            remember_http_approvals: true,
            reuse_http_batch_review: false,
            remember_ssh_approvals: true,
            remember_sudo_approvals: true,
            remember_http_credentials: true,
            confirm_ssh_commands: false,
        }
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Tools {
    pub read: ReadBehavior,
    pub terminal: TerminalBehavior,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ReadBehavior {
    pub default_lines: u16,
}

impl Default for ReadBehavior {
    fn default() -> Self {
        Self {
            default_lines: 2_000,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct TerminalBehavior {
    pub foreground_wait_ms: u16,
    pub system_toolchain: bool,
}

impl Default for TerminalBehavior {
    fn default() -> Self {
        Self {
            foreground_wait_ms: 5_000,
            system_toolchain: false,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Harness {
    pub announce_instruction_reload: bool,
    pub announce_terminal_job_start: bool,
    pub show_sidebar: bool,
}

impl Default for Harness {
    fn default() -> Self {
        Self {
            announce_instruction_reload: true,
            announce_terminal_job_start: true,
            show_sidebar: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PreferencesSource {
    File,
    Defaults,
    Invalid,
}

pub(super) fn invalid_preferences() -> (PreferencesSource, Preferences) {
    (
        PreferencesSource::Invalid,
        Preferences {
            version: VERSION,
            tools: Tools::default(),
            harness: Harness::default(),
            session_retention: SessionRetention::default(),
            knowledge_retention: KnowledgeRetention::default(),
            features: Features {
                memory: false,
                knowledge: false,
            },
            projects: Vec::new(),
            approvals: Approvals {
                mode: ApprovalMode::Strict,
                review: ReviewPreferences::default(),
                low_risk: LowRisk {
                    remember_text_reads: false,
                    remember_directory_listings: false,
                    remember_questions: false,
                },
                moderate_risk: ModerateRisk {
                    confirm_ssh_listings: true,
                },
                high_risk: HighRisk {
                    remember_http_approvals: false,
                    reuse_http_batch_review: false,
                    remember_ssh_approvals: false,
                    remember_sudo_approvals: false,
                    remember_http_credentials: false,
                    confirm_ssh_commands: true,
                },
            },
        },
    )
}

pub(super) fn parse(text: &str) -> Result<Preferences, PreferenceDiagnostic> {
    let parsed: Preferences = toml::from_str(text).map_err(|error: toml::de::Error| {
        let mut diagnostic = PreferenceDiagnostic::code("toml");
        diagnostic.line = error.span().map(|span| {
            1 + text
                .as_bytes()
                .iter()
                .take(span.start)
                .filter(|&&byte| byte == b'\n')
                .count()
        });
        diagnostic
    })?;
    if parsed.version != VERSION {
        return Err(PreferenceDiagnostic::field("version", "version"));
    }
    if !(1..=2_000).contains(&parsed.tools.read.default_lines) {
        return Err(PreferenceDiagnostic::field(
            "range",
            "tools.read.default_lines",
        ));
    }
    if parsed.tools.terminal.foreground_wait_ms > 15_000 {
        return Err(PreferenceDiagnostic::field(
            "range",
            "tools.terminal.foreground_wait_ms",
        ));
    }
    if !(1..=3_650).contains(&parsed.session_retention.archive_after_days) {
        return Err(PreferenceDiagnostic::field(
            "range",
            "session_retention.archive_after_days",
        ));
    }
    if !(1..=3_650).contains(&parsed.session_retention.delete_after_days) {
        return Err(PreferenceDiagnostic::field(
            "range",
            "session_retention.delete_after_days",
        ));
    }
    if parsed.session_retention.startup_check_hours > 720 {
        return Err(PreferenceDiagnostic::field(
            "range",
            "session_retention.startup_check_hours",
        ));
    }
    let retention = parsed.knowledge_retention;
    if !(1..=10_000).contains(&retention.max_archived_records) {
        return Err(PreferenceDiagnostic::field(
            "range",
            "knowledge_retention.max_archived_records",
        ));
    }
    for (field, days) in [
        (
            "knowledge_retention.task_archive_after_days",
            retention.task_archive_after_days,
        ),
        (
            "knowledge_retention.draft_archive_after_days",
            retention.draft_archive_after_days,
        ),
        (
            "knowledge_retention.purge_after_days",
            retention.purge_after_days,
        ),
    ] {
        if !(1..=3_650).contains(&days) {
            return Err(PreferenceDiagnostic::field("range", field));
        }
    }
    let mut paths = std::collections::BTreeSet::new();
    if parsed.projects.len() > 16
        || parsed.projects.iter().any(|p| {
            p.root.len() > 512
                || p.root == "/"
                || !Path::new(&p.root).is_absolute()
                || p.root
                    .split('/')
                    .skip(1)
                    .any(|part| matches!(part, "" | "." | ".."))
                || p.root.chars().any(char::is_control)
                || p.terminal_files.as_ref().is_some_and(|files| {
                    let mut seen = std::collections::BTreeSet::new();
                    files.len() > 16
                        || files.iter().any(|file| {
                            file.len() > 512
                                || file.chars().any(char::is_control)
                                || file.split('/').any(|part| {
                                    part.is_empty()
                                        || part.starts_with('.')
                                        || part.eq_ignore_ascii_case("secrets")
                                        || part.eq_ignore_ascii_case("credentials")
                                })
                                || !seen.insert(file)
                        })
                })
                || !paths.insert(&p.root)
                || !std::fs::canonicalize(&p.root).is_ok_and(|canonical| {
                    canonical.as_os_str() == Path::new(&p.root).as_os_str() && canonical.is_dir()
                })
        })
    {
        return Err(PreferenceDiagnostic::field("projects", "projects"));
    }
    Ok(parsed)
}
