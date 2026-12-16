//! Project actor contract. The trusted host resolves the actor; this type never grants access alone.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    content = "id",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum ProjectActor {
    Operator,
    Primary(String),
    Secondary(String),
}

impl ProjectActor {
    pub fn valid(&self) -> bool {
        let id = match self {
            Self::Operator => return true,
            Self::Primary(id) | Self::Secondary(id) => id,
        };
        !id.is_empty()
            && id.len() <= 64
            && id.as_bytes()[0].is_ascii_alphanumeric()
            && id
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
    }

    pub fn may_edit(&self, origin: &Self) -> bool {
        !matches!(self, Self::Secondary(_)) || self == origin
    }
}

/// Distinguish a filtered record from loss of project authority or storage failure.
pub fn record_visible(decision: Result<(), crate::Error>) -> Result<bool, crate::Error> {
    match decision {
        Ok(()) => Ok(true),
        Err(error) if error.code == "knowledge_record_hidden" => Ok(false),
        Err(error) => Err(error),
    }
}
