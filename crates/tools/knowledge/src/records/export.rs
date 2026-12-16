//! Explicit versionable export. Treat saved project content as inert text.
use super::model::{Id, Stored};

fn sanitize(text: &str) -> String {
    // A versionable export is inert Markdown text, not executable markup or an embedded link.
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn inline_text(text: &str) -> String {
    use std::fmt::Write as _;

    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            ':' | '(' | ')' | '[' | ']' | '!' | '*' | '_' | '`' | '~' | '#' | '\\' | '.' | '@' => {
                write!(escaped, "&#{};", u32::from(ch)).expect("writing to a String");
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

pub(super) fn markdown(id: &Id, stored: &Stored) -> String {
    let content = &stored.content;
    let mut lines = vec![
        format!("## {}", inline_text(&content.title)),
        format!(
            "ID: `{}\u{3a}{}`",
            serde_json::to_value(id.kind)
                .unwrap_or_default()
                .as_str()
                .unwrap_or("record"),
            id.slug
        ),
    ];
    if let Some(state) = &content.state {
        let value = serde_json::to_value(state).unwrap_or_default();
        lines.push(format!("Status: {}", value.as_str().unwrap_or_default()));
    }
    if let Some(reference) = content.reference.as_deref() {
        lines.push(format!("Reference: {}", inline_text(reference)));
    }
    lines.extend([
        String::new(),
        "<pre>".to_owned(),
        sanitize(&content.body),
        "</pre>".to_owned(),
    ]);
    lines.join("\n") + "\n"
}

#[cfg(test)]
mod tests {
    use super::inline_text;

    #[test]
    fn export_inline_fields_do_not_open_markup_or_autolinks() {
        assert_eq!(
            inline_text("[Example](https://example.com) & <em>"),
            "&#91;Example&#93;&#40;https&#58;//example&#46;com&#41; &amp; &lt;em&gt;"
        );
        assert_eq!(inline_text("**bold**"), "&#42;&#42;bold&#42;&#42;");
    }
}
