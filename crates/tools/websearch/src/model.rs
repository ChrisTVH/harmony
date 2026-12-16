use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderId {
    Firecrawl,
    Tinyfish,
    Exa,
    Parallel,
    Tavily,
    Codex,
}

impl ProviderId {
    pub const ALL: [Self; 6] = [
        Self::Firecrawl,
        Self::Tinyfish,
        Self::Exa,
        Self::Parallel,
        Self::Tavily,
        Self::Codex,
    ];

    pub(crate) fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|value| value.key() == id)
    }

    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Firecrawl => "firecrawl",
            Self::Tinyfish => "tinyfish",
            Self::Exa => "exa",
            Self::Parallel => "parallel",
            Self::Tavily => "tavily",
            Self::Codex => "codex",
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Firecrawl => "Firecrawl",
            Self::Tinyfish => "TinyFish",
            Self::Exa => "Exa",
            Self::Parallel => "Parallel",
            Self::Tavily => "Tavily",
            Self::Codex => "Codex (Luna)",
        }
    }
}

#[derive(Serialize)]
pub struct ProviderInfo {
    pub(crate) id: ProviderId,
    pub(crate) name: &'static str,
    pub(crate) state: &'static str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    pub(crate) query: String,
    pub(crate) provider: Option<String>,
    #[serde(default, deserialize_with = "reviewed_providers")]
    pub(crate) reviewed_providers: Option<Vec<ProviderId>>,
}

fn reviewed_providers<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<ProviderId>>, D::Error> {
    Vec::deserialize(deserializer).map(Some)
}

#[derive(Serialize)]
pub struct SearchResult {
    pub provider: ProviderId,
    pub results: Vec<Hit>,
}

#[derive(Serialize)]
pub struct Hit {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}
