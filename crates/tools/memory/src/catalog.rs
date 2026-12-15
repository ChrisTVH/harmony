use harmony_storage::Key;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Slot {
    Language,
    Detail,
    WritingFormat,
    WritingExamples,
    CodingExplanation,
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Topic {
    Writing,
    Coding,
}

impl Topic {
    pub(crate) const ALL: [Self; 2] = [Self::Writing, Self::Coding];

    pub(crate) fn index_key(self) -> Key {
        Key::parse(match self {
            Self::Writing => "index-writing",
            Self::Coding => "index-coding",
        })
        .expect("static Memory index key")
    }

    pub(crate) fn metadata(self) -> (&'static str, &'static str, &'static [&'static str]) {
        match self {
            Self::Writing => (
                "Writing",
                "Writing format and examples",
                &["prose", "redaccion"],
            ),
            Self::Coding => (
                "Coding",
                "Code explanation style",
                &["code", "programacion"],
            ),
        }
    }

    pub(crate) fn slots(self) -> &'static [Slot] {
        match self {
            Self::Writing => &[Slot::WritingFormat, Slot::WritingExamples],
            Self::Coding => &[Slot::CodingExplanation],
        }
    }
}

impl Slot {
    pub(crate) const BASE: [Self; 2] = [Self::Language, Self::Detail];

    pub(crate) fn topic(self) -> Option<Topic> {
        match self {
            Self::Language | Self::Detail => None,
            Self::WritingFormat | Self::WritingExamples => Some(Topic::Writing),
            Self::CodingExplanation => Some(Topic::Coding),
        }
    }

    pub(crate) fn key(self) -> Key {
        Key::parse(match self {
            Self::Language => "language",
            Self::Detail => "detail",
            Self::WritingFormat => "writing-format",
            Self::WritingExamples => "writing-examples",
            Self::CodingExplanation => "coding-explanation",
        })
        .expect("static Memory key")
    }

    pub(crate) fn accepts(self, value: &str) -> bool {
        match self {
            Self::Language => matches!(value, "en" | "es" | "de" | "fr" | "it" | "ja" | "pt"),
            Self::Detail => matches!(value, "brief" | "balanced" | "detailed"),
            Self::WritingFormat => matches!(value, "prose" | "bullets"),
            Self::WritingExamples => matches!(value, "none" | "one" | "several"),
            Self::CodingExplanation => matches!(value, "summary" | "step-by-step"),
        }
    }
}
