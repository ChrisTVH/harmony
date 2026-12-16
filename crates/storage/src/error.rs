use std::{fmt, io};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    UnsafeLocation,
    InvalidKey,
    InvalidRevision,
    Limit,
    Conflict,
    EvidenceStale,
    LinkedPlanInactive,
    TaskDependenciesChanged,
    InvalidDatabase,
    UnsupportedSqlite,
    MissingFts5,
    InvalidSearch,
    Sqlite(i32),
}

impl From<io::Error> for Error {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "Storage I/O: {error}"),
            Self::UnsafeLocation => {
                f.write_str("Storage requires a private operator-owned directory and database.")
            }
            Self::InvalidKey => f.write_str("Invalid storage identifier."),
            Self::InvalidRevision => f.write_str("Invalid storage revision."),
            Self::Limit => f.write_str("Storage request exceeds its limit."),
            Self::TaskDependenciesChanged => {
                f.write_str("A Knowledge task prerequisite is missing or belongs to another plan.")
            }
            Self::LinkedPlanInactive => f.write_str("The linked Knowledge plan is not active."),
            Self::EvidenceStale => {
                f.write_str("A bound Knowledge record changed or is no longer active.")
            }
            Self::Conflict => f.write_str("Storage record changed; reload it before retrying."),
            Self::InvalidDatabase => f.write_str("Not a supported Harmony storage database."),
            Self::UnsupportedSqlite => {
                f.write_str("Harmony storage requires SQLite 3.37 or later.")
            }
            Self::MissingFts5 => f.write_str("Harmony search requires SQLite with FTS5 enabled."),
            Self::InvalidSearch => {
                f.write_str("Search requires 1–16 words and at most 512 UTF-8 bytes.")
            }
            Self::Sqlite(code) => write!(f, "SQLite operation failed ({code})."),
        }
    }
}

impl std::error::Error for Error {}
