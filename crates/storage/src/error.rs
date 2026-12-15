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
    InvalidDatabase,
    UnsupportedSqlite,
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
            Self::Conflict => f.write_str("Storage record changed; reload it before retrying."),
            Self::InvalidDatabase => f.write_str("Not a supported Harmony storage database."),
            Self::UnsupportedSqlite => {
                f.write_str("Harmony storage requires SQLite 3.37 or later.")
            }
            Self::Sqlite(code) => write!(f, "SQLite operation failed ({code})."),
        }
    }
}

impl std::error::Error for Error {}
