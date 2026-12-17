//! Bounded UTF-8 content for JSONL. HTML is source, never rendered.
use harmony_core::Error;
use serde_json::{Value, json};

const MAX_JSON_TEXT: usize = 36 * 1024;

pub(super) fn content_type(header: &str) -> Result<&'static str, Error> {
    let unsupported = || {
        Error::new(
            "unsupported_content",
            "Only UTF-8 text, Markdown and HTML source are supported.",
        )
    };
    // Commas are not field separators in a quoted parameter. Outside
    // quotes they would make a singleton Content-Type ambiguous.
    let (mut quoted, mut escaped, mut multiple) = (false, false, false);
    let mut parts = header.split(|ch| {
        match ch {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            ',' if !quoted => multiple = true,
            ';' if !quoted => return true,
            _ => {}
        }
        false
    });
    let kind = match parts
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "text/plain" => "text/plain",
        "text/markdown" | "text/x-markdown" => "text/markdown",
        "text/html" => "text/html",
        "application/xhtml+xml" => "application/xhtml+xml",
        _ => return Err(unsupported()),
    };
    for part in parts {
        if let Some((key, value)) = part.split_once('=')
            && key.trim().eq_ignore_ascii_case("charset")
            && !value.trim().trim_matches('"').eq_ignore_ascii_case("utf-8")
        {
            return Err(unsupported());
        }
    }
    if quoted || multiple {
        return Err(unsupported());
    }
    Ok(kind)
}

pub(super) struct Document {
    pub(super) url: String,
    kind: &'static str,
    text: String,
}

impl Document {
    pub(super) fn new(url: String, kind: &'static str, body: Vec<u8>) -> Result<Self, Error> {
        let mut text = String::from_utf8(body).map_err(|_| {
            Error::new(
                "unsupported_content",
                "The response body is not valid UTF-8.",
            )
        })?;
        if text.starts_with('\u{feff}') {
            text.drain(..'\u{feff}'.len_utf8());
        }
        Ok(Self { url, kind, text })
    }

    pub(super) fn preview(&self) -> Value {
        let end = page_end(&self.text, 0);
        json!({
            "url": self.url, "content_type": self.kind, "text": &self.text[..end],
            "truncated": end < self.text.len(), "trust": "untrusted_external",
        })
    }

    pub(super) fn page(&self, start: usize) -> (Value, Option<usize>) {
        let end = page_end(&self.text, start);
        let next = (end < self.text.len()).then_some(end);
        (
            json!({
                "url": self.url, "content_type": self.kind, "text": &self.text[start..end],
                "offset": start, "next_offset": next, "total_bytes": self.text.len(),
                "trust": "untrusted_external",
            }),
            next,
        )
    }
}

fn page_end(text: &str, start: usize) -> usize {
    let mut cost = 2; // JSON quotes.
    let mut end = start;
    for ch in text[start..].chars() {
        cost += match ch {
            '\u{0008}' | '\u{000c}' | '\n' | '\r' | '\t' | '"' | '\\' => 2,
            '\u{0000}'..='\u{001f}' => 6,
            other => other.len_utf8(),
        };
        if cost > MAX_JSON_TEXT {
            break;
        }
        end += ch.len_utf8();
    }
    end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_supported_payloads() {
        assert_eq!(
            content_type("TEXT/HTML; charset=\"UTF-8\"").ok(),
            Some("text/html")
        );
        assert!(content_type("text/html; charset=windows-1252").is_err());
        assert!(content_type("image/png").is_err());
        assert!(content_type("text/html; lang=en, text/plain").is_err());
        assert!(content_type(r#"text/html; title="one, two"#).is_err());
        assert_eq!(
            content_type(r#"text/html; title="one, \"two\"; three"; charset=UTF-8"#).ok(),
            Some("text/html")
        );
        assert!(Document::new("https://example.org/".into(), "text/plain", vec![0xff]).is_err());
    }

    #[test]
    fn caps_encoded_text_at_a_unicode_boundary() {
        let text = "\u{0001}🦀".repeat(5000);
        let document = Document::new(
            "https://example.org/".into(),
            "text/plain",
            text.as_bytes().to_vec(),
        )
        .ok()
        .unwrap();
        let output = document.preview();
        let kept = output["text"].as_str().unwrap();
        assert!(text.starts_with(kept));
        assert!(serde_json::to_vec(kept).unwrap().len() <= MAX_JSON_TEXT);
        assert_eq!(output["truncated"], true);
    }
}
