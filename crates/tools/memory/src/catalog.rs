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
    TestScope,
    ReviewOrder,
    ReferenceOrder,
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Topic {
    Writing,
    Coding,
    Workflow,
}

impl Topic {
    pub(crate) const ALL: [Self; 3] = [Self::Writing, Self::Coding, Self::Workflow];

    pub(crate) fn index_key(self) -> Key {
        Key::parse(match self {
            Self::Writing => "index-writing",
            Self::Coding => "index-coding",
            Self::Workflow => "index-workflow",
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
            Self::Workflow => (
                "Workflow",
                "Testing, review, and reference preferences",
                &["work", "flujo"],
            ),
        }
    }

    pub(crate) fn slots(self) -> &'static [Slot] {
        match self {
            Self::Writing => &[Slot::WritingFormat, Slot::WritingExamples],
            Self::Coding => &[Slot::CodingExplanation],
            Self::Workflow => &[Slot::TestScope, Slot::ReviewOrder, Slot::ReferenceOrder],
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
            Self::TestScope | Self::ReviewOrder | Self::ReferenceOrder => Some(Topic::Workflow),
        }
    }

    pub(crate) fn key(self) -> Key {
        Key::parse(match self {
            Self::Language => "language",
            Self::Detail => "detail",
            Self::WritingFormat => "writing-format",
            Self::WritingExamples => "writing-examples",
            Self::CodingExplanation => "coding-explanation",
            Self::TestScope => "test-scope",
            Self::ReviewOrder => "review-order",
            Self::ReferenceOrder => "reference-order",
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
            Self::TestScope => matches!(value, "targeted-tests" | "full-suite"),
            Self::ReviewOrder => matches!(value, "blocking-first" | "file-by-file"),
            Self::ReferenceOrder => matches!(value, "local-first" | "official-first"),
        }
    }
}
