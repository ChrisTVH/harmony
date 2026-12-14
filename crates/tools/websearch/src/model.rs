use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderId {
    Firecrawl,
    Tinyfish,
}

impl ProviderId {
    pub(crate) fn parse(id: &str) -> Option<Self> {
        match id {
            "firecrawl" => Some(Self::Firecrawl),
            "tinyfish" => Some(Self::Tinyfish),
            _ => None,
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
