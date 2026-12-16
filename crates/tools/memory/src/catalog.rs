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

    pub(crate) fn search_key(self) -> Key {
        Key::parse(match self {
            Self::Writing => "writing",
            Self::Coding => "coding",
            Self::Workflow => "workflow",
        })
        .expect("static Memory search key")
    }

    pub(crate) fn index_key(self) -> Key {
        Key::parse(match self {
            Self::Writing => "index-writing",
            Self::Coding => "index-coding",
            Self::Workflow => "index-workflow",
        })
        .expect("static Memory index key")
    }

    pub(crate) fn path(self) -> &'static str {
        match self {
            Self::Writing => "memory/writing",
            Self::Coding => "memory/coding",
            Self::Workflow => "memory/workflow",
        }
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

    fn values(self) -> &'static [&'static str] {
        match self {
            Self::Language => &["en", "es", "de", "fr", "it", "ja", "pt"],
            Self::Detail => &["brief", "balanced", "detailed"],
            Self::WritingFormat => &["prose", "bullets"],
            Self::WritingExamples => &["none", "one", "several"],
            Self::CodingExplanation => &["summary", "step-by-step"],
            Self::TestScope => &["targeted-tests", "full-suite"],
            Self::ReviewOrder => &["blocking-first", "file-by-file"],
            Self::ReferenceOrder => &["local-first", "official-first"],
        }
    }

    pub(crate) fn admit(self, input: &str) -> Option<Admitted> {
        self.values()
            .iter()
            .copied()
            .find(|&value| value == input)
            .map(|value| Admitted { slot: self, value })
    }
}

/// A persistable preference is an exact token from the static catalogue,
/// never a borrowed substring or a copy of the operator's request.
pub(crate) struct Admitted {
    slot: Slot,
    value: &'static str,
}

impl Admitted {
    pub(crate) fn slot(&self) -> Slot {
        self.slot
    }

    pub(crate) fn value(&self) -> &'static str {
        self.value
    }
}
