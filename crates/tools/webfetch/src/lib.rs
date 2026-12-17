//! Fetch a single explicitly enabled, public HTTPS resource.
mod content;
mod target;
mod transport;

use harmony_core::{Capability, Error};
use serde::Deserialize;
use serde_json::{Value, json};

pub const PREPARE: Capability = Capability {
    operation: "webfetch.prepare",
    summary: "Validate and normalize a web fetch URL without network access.",
    permissions: &[],
};
pub const FETCH: Capability = Capability {
    operation: "webfetch.get",
    summary: "Fetch one public HTTPS URL with local permission.",
    permissions: &["network"],
};

pub const NEXT: Capability = Capability {
    operation: "webfetch.next",
    summary: "Read the next page of the already downloaded body on this connection.",
    permissions: &[],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    url: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FetchInput {
    url: String,
    #[serde(default)]
    complete: bool,
    #[serde(default)]
    format: Format,
    timeout: Option<u64>,
    #[serde(default)]
    report_redirect: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Text,
    #[default]
    Markdown,
    Html,
}

impl Format {
    fn accept(&self) -> &'static str {
        match self {
            Self::Text => {
                "text/plain, text/markdown;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.7"
            }
            Self::Markdown => {
                "text/markdown, text/plain;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.7"
            }
            Self::Html => "text/html, application/xhtml+xml, text/plain;q=0.8, text/markdown;q=0.7",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NextInput {
    offset: usize,
}

fn enabled() -> Result<(), Error> {
    if std::env::var("HARMONY_WEBFETCH_ENABLED").as_deref() != Ok("1") {
        return Err(Error::new(
            "fetch_disabled",
            "Web fetch is disabled by local policy.",
        ));
    }
    Ok(())
}

fn params<T: serde::de::DeserializeOwned>(input: Option<Value>) -> Result<T, Error> {
    serde_json::from_value(input.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Invalid web fetch parameters."))
}

pub fn prepare(input: Option<Value>) -> Result<Value, Error> {
    enabled()?;
    let input: Input = params(input)?;
    let url = target::parse(&input.url)?;
    harmony_core::permissions::LocalPolicy::load()?.reviewed("web.fetch", &[url.as_str()])?;
    Ok(json!({"url":url.as_str()}))
}

#[derive(Default)]
pub struct Fetcher {
    pending: Option<(content::Document, usize)>,
}

impl Fetcher {
    pub fn fetch(&mut self, input: Option<Value>) -> Result<Value, Error> {
        enabled()?;
        self.pending = None;
        let input: FetchInput = params(input)?;
        let url = target::parse(&input.url)?;
        harmony_core::permissions::LocalPolicy::load()?.reviewed("web.fetch", &[url.as_str()])?;
        let timeout = input.timeout.unwrap_or(30);
        if !(1..=120).contains(&timeout) {
            return Err(Error::new(
                "invalid_request",
                "Use a fetch timeout of 1–120 seconds.",
            ));
        }
        let result = transport::fetch(
            url,
            input.format.accept(),
            std::time::Duration::from_secs(timeout),
            input.report_redirect,
        )?;
        let document = match result {
            transport::Response::Document(document) => document,
            transport::Response::Redirect { from, to } => {
                return Ok(json!({"url":from, "redirect_url":to}));
            }
        };
        if input.complete {
            Ok(self.page(document, 0))
        } else {
            Ok(document.preview())
        }
    }

    pub fn next(&mut self, input: Option<Value>) -> Result<Value, Error> {
        enabled()?;
        let input: NextInput = params(input)?;
        self.resume(input.offset)
    }

    fn resume(&mut self, offset: usize) -> Result<Value, Error> {
        let (document, expected) = self.pending.take().ok_or_else(invalid_offset)?;
        if expected != offset {
            // Refuse invalid offsets without losing the legitimate cursor.
            self.pending = Some((document, expected));
            return Err(invalid_offset());
        }
        Ok(self.page(document, offset))
    }

    fn page(&mut self, document: content::Document, offset: usize) -> Value {
        let (page, next) = document.page(offset);
        self.pending = next.map(|cursor| (document, cursor));
        page
    }
}

fn invalid_offset() -> Error {
    Error::new(
        "fetch_cursor",
        "Use the next offset from the same web fetch connection.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continues_cached_pages_without_repeating_or_losing_bytes() {
        let body = format!("{}<main>Guide</main>", "\u{0001}🦀".repeat(12000));
        let doc = content::Document::new(
            "https://example.org/".into(),
            "text/html",
            format!("\u{feff}{body}").into_bytes(),
        )
        .ok()
        .unwrap();
        let mut fetcher = Fetcher::default();
        let mut page = fetcher.page(doc, 0);
        assert_eq!(page["total_bytes"], body.len());
        let mut received = String::new();
        while let Some(offset) = page["next_offset"].as_u64() {
            received.push_str(page["text"].as_str().unwrap());
            assert!(fetcher.resume(0).is_err());
            assert_eq!(offset as usize, received.len());
            page = fetcher.resume(offset as usize).ok().unwrap();
            assert!(serde_json::to_vec(&page).unwrap().len() < 64 * 1024);
        }
        received.push_str(page["text"].as_str().unwrap());
        assert_eq!(received, body);
        assert!(fetcher.resume(received.len()).is_err());
    }
}
