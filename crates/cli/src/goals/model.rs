use harmony_core::Error;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) const MAX_GOALS: usize = 64;
pub(super) const RECORD_LIMIT: u64 = 16 * 1024;
const MAX_REVISION: u32 = u32::MAX - 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Scope {
    pub root: String,
    pub device: u64,
    pub inode: u64,
    pub birth_seconds: u64,
    pub birth_nanos: u32,
    pub profile: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    Open,
    Paused,
    Completed,
    Abandoned,
}

impl State {
    pub fn active(self) -> bool {
        matches!(self, Self::Open | Self::Paused)
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Criterion {
    text: String,
    evidence: Option<String>,
    current: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Goal {
    pub version: u8,
    pub id: u32,
    pub scope: Scope,
    pub revision: u32,
    pub state: State,
    objective: String,
    criteria: Vec<Criterion>,
    created_at: u64,
    updated_at: u64,
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Input {
    List,
    New {
        objective: String,
        criteria: Vec<String>,
    },
    Inspect {
        id: u32,
    },
    Attach {
        id: u32,
    },
    Archive {
        id: u32,
        revision: u32,
        confirm: bool,
    },
    Update {
        id: u32,
        revision: u32,
        change: Change,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Change {
    Evidence { criterion: usize, reference: String },
    Pause,
    Resume,
    Complete { confirm: bool },
    Abandon { confirm: bool },
}

fn clean(text: &str, max: usize) -> bool {
    !text.trim().is_empty()
        && text.len() <= max
        && text.chars().all(|ch| {
            !ch.is_control()
                && !matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' |
            '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn reference(text: &str) -> bool {
    clean(text, 256)
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b" ._:/#@-+()".contains(&c))
}

fn now() -> Result<u64, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_secs())
        .map_err(|_| Error::new("goal_clock", "The system clock is unavailable."))
}

pub(super) fn invalid() -> Error {
    Error::new(
        "invalid_goal",
        "Invalid goal input. Use bounded, non-secret single-line text and short evidence references.",
    )
}

impl Goal {
    pub fn new(
        id: u32,
        scope: Scope,
        objective: String,
        criteria: Vec<String>,
    ) -> Result<Self, Error> {
        let time = now()?;
        let goal = Self {
            version: 1,
            id,
            scope,
            revision: 1,
            state: State::Open,
            objective,
            criteria: criteria
                .into_iter()
                .map(|text| Criterion {
                    text,
                    evidence: None,
                    current: false,
                })
                .collect(),
            created_at: time,
            updated_at: time,
        };
        if !goal.valid(id) {
            return Err(invalid());
        }
        Ok(goal)
    }

    pub fn valid(&self, id: u32) -> bool {
        self.version == 1
            && self.id == id
            && id > 0
            && (1..=MAX_REVISION).contains(&self.revision)
            && self.created_at <= self.updated_at
            && self.scope.root.starts_with('/')
            && clean(&self.scope.root, 4096)
            && self.scope.birth_nanos < 1_000_000_000
            && !self.scope.profile.is_empty()
            && self.scope.profile.len() <= 48
            && self
                .scope
                .profile
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"-_".contains(&c))
            && clean(&self.objective, 512)
            && (1..=8).contains(&self.criteria.len())
            && self.criteria.iter().all(|c| {
                clean(&c.text, 240)
                    && c.evidence.as_deref().is_none_or(reference)
                    && (!c.current || c.evidence.is_some())
            })
            && (self.state != State::Completed || self.criteria.iter().all(|c| c.current))
            && (self.state != State::Paused || self.criteria.iter().all(|c| !c.current))
    }

    pub fn update(&mut self, expected: u32, change: Change) -> Result<(), Error> {
        if self.revision != expected {
            return Err(Error::new(
                "goal_stale",
                "The goal has changed. Review its current revision before retrying.",
            ));
        }
        if !self.state.active() {
            return Err(closed());
        }
        let next = self
            .revision
            .checked_add(1)
            .filter(|revision| *revision <= MAX_REVISION)
            .ok_or_else(|| Error::new("goal_limit", "The goal revision limit was reached."))?;
        let time = now()?;
        match change {
            Change::Evidence {
                criterion,
                reference: text,
            } if self.state == State::Open && reference(&text) => {
                let row = criterion
                    .checked_sub(1)
                    .and_then(|i| self.criteria.get_mut(i))
                    .ok_or_else(invalid)?;
                row.evidence = Some(text);
                row.current = true;
            }
            Change::Pause if self.state == State::Open => {
                self.state = State::Paused;
                for row in &mut self.criteria {
                    row.current = false;
                }
            }
            Change::Resume if self.state == State::Paused => self.state = State::Open,
            Change::Complete { confirm: true } if self.state == State::Open => {
                if self.criteria.iter().any(|row| !row.current) {
                    return Err(Error::new(
                        "goal_evidence_missing",
                        "Every criterion needs current evidence before completion.",
                    ));
                }
                self.state = State::Completed;
            }
            Change::Abandon { confirm: true } => self.state = State::Abandoned,
            _ => {
                return Err(Error::new(
                    "goal_transition",
                    "This goal action is not valid in the current state or was not explicitly confirmed.",
                ));
            }
        }
        self.revision = next;
        self.updated_at = self.updated_at.max(time);
        Ok(())
    }
}

pub(super) fn closed() -> Error {
    Error::new(
        "goal_closed",
        "A closed goal cannot be attached or changed.",
    )
}
