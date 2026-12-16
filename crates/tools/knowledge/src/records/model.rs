use std::path::Path;

use harmony_core::{Error, workspace::sensitive_path};
use harmony_storage::Key;
use serde::{Deserialize, Serialize};
use time::Date;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Task,
    Plan,
    Note,
    Evidence,
}

impl Kind {
    pub(crate) fn capacity(self) -> usize {
        match self {
            Self::Note => 200,
            Self::Task | Self::Plan => 500,
            Self::Evidence => 64,
        }
    }

    pub(crate) fn prefix(self) -> Result<Key, Error> {
        Key::parse(&format!("{}-", self.label())).map_err(|_| invalid())
    }

    fn label(self) -> &'static str {
        match self {
            Self::Task => "task",
            Self::Plan => "plan",
            Self::Note => "note",
            Self::Evidence => "evidence",
        }
    }
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Id {
    pub(crate) kind: Kind,
    pub(crate) slug: String,
}

impl Id {
    pub(crate) fn key(&self) -> Result<Key, Error> {
        if self.slug.is_empty()
            || self.slug.len() > 40
            || !self.slug.as_bytes()[0].is_ascii_alphanumeric()
            || !self
                .slug
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return Err(invalid());
        }
        Key::parse(&format!("{}-{}", self.kind.label(), self.slug)).map_err(|_| invalid())
    }

    pub(crate) fn from_key(key: &Key) -> Result<Self, Error> {
        let (kind, slug) = key.as_str().split_once('-').ok_or_else(invalid)?;
        let kind = match kind {
            "task" => Kind::Task,
            "plan" => Kind::Plan,
            "note" => Kind::Note,
            "evidence" => Kind::Evidence,
            _ => return Err(invalid()),
        };
        let id = Self {
            kind,
            slug: slug.to_owned(),
        };
        id.key()?;
        Ok(id)
    }
}

#[derive(Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Visibility {
    #[default]
    Private,
    Versionable,
}

#[derive(Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum State {
    Todo,
    Doing,
    Done,
}

#[derive(Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Content {
    pub(crate) title: String,
    pub(crate) body: String,
    #[serde(default)]
    pub(crate) visibility: Visibility,
    pub(crate) state: Option<State>,
    pub(crate) reference: Option<String>,
}

fn disallowed(ch: char) -> bool {
    ch.is_control()
        || matches!(ch, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

impl Content {
    pub(crate) fn validate(&self, kind: Kind) -> Result<(), Error> {
        if self.title.trim() != self.title
            || self.title.is_empty()
            || self.title.encode_utf16().count() > 160
            || self.title.chars().any(disallowed)
            || self.body.trim().is_empty()
            || self.body.len() > 800_000
            || self.body.encode_utf16().count()
                > match kind {
                    Kind::Note => 3_000,
                    Kind::Task => 1_000,
                    Kind::Plan => 200_000,
                    Kind::Evidence => 2_048,
                }
            || self
                .body
                .chars()
                .any(|ch| !matches!(ch, '\n' | '\t') && disallowed(ch))
            || (kind == Kind::Task) != self.state.is_some()
            || (kind == Kind::Evidence) != self.reference.is_some()
        {
            return Err(invalid());
        }
        if let Some(path) = self.reference.as_deref()
            && (path.len() > 240
                || path.contains('\\')
                || path.contains(':')
                || path.chars().any(disallowed)
                || path
                    .split('/')
                    .any(|part| matches!(part, "" | "." | ".." | ".git"))
                || sensitive_path(Path::new(path)))
        {
            return Err(invalid());
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stored {
    pub(crate) content: Content,
    pub(crate) updated_utc: String,
}

impl Stored {
    pub(crate) fn valid(&self, kind: Kind) -> Result<(), Error> {
        self.content.validate(kind)?;
        if self.updated_utc.len() != 10
            || Date::parse(
                &self.updated_utc,
                time::macros::format_description!("[year]-[month]-[day]"),
            )
            .is_err()
        {
            return Err(invalid());
        }
        Ok(())
    }
}

pub(crate) fn invalid() -> Error {
    Error::new(
        "knowledge_invalid",
        "Invalid Knowledge kind, ID or record fields.",
    )
}

pub(crate) fn parse_resource(resource: &str) -> Result<Id, Error> {
    let (family, slug) = resource.split_once(':').ok_or_else(invalid)?;
    let kind = match family {
        "note" => Kind::Note,
        "task" => Kind::Task,
        "plan" => Kind::Plan,
        _ => return Err(invalid()),
    };
    let id = Id {
        kind,
        slug: slug.to_owned(),
    };
    id.key()?;
    Ok(id)
}

pub(crate) fn format_resource(key: &Key) -> Option<String> {
    let (kind, slug) = key.as_str().split_once('-')?;
    let resource = format!("{kind}:{slug}");
    parse_resource(&resource).ok().map(|_| resource)
}
