use std::{
    fs::{File, Metadata},
    io::BufReader,
};

use harmony_core::Error;
use serde_json::{Value, json};

const MAX_FILE: usize = 16 * 1024 * 1024;
const MAX_PAGE: usize = 8 * 1024;

pub(crate) fn read(
    mut file: BufReader<File>,
    metadata: &Metadata,
    offset: i32,
    limit: usize,
    line_byte_offset: Option<usize>,
) -> Result<Value, Error> {
    let bounded = harmony_generic::io::read_bounded(&mut file, MAX_FILE)
        .map_err(|_| crate::filesystem::open_file_error())?;
    let bytes = bounded.bytes;
    if crate::media::revision(
        &file
            .get_ref()
            .metadata()
            .map_err(|_| crate::filesystem::open_file_error())?,
    ) != crate::media::revision(metadata)
    {
        return Err(crate::media::changed());
    }
    if bounded.exceeded {
        return Err(Error::new(
            "file_too_large",
            "Text files must not exceed 16 MiB.",
        ));
    }
    let binary = || Error::new("unsupported_format", "File is not supported UTF-8 text.");
    if bytes.iter().any(|b| matches!(b, 0..=8 | 14..=31)) || bytes.starts_with(b"%PDF-") {
        return Err(binary());
    }
    let content = std::str::from_utf8(&bytes).map_err(|_| binary())?;
    paginate(content, offset, limit, line_byte_offset)
}

pub(crate) fn paginate(
    content: &str,
    offset: i32,
    limit: usize,
    line_byte_offset: Option<usize>,
) -> Result<Value, Error> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let total = content.lines().count();
    let start = if offset < 0 {
        total.saturating_sub(offset.unsigned_abs() as usize)
    } else {
        offset as usize - 1
    };
    if start >= total && start != 0 {
        return Err(Error::new(
            "offset_out_of_range",
            "Requested line is beyond the end of the file.",
        ));
    }
    if line_byte_offset.is_some() && total == 0 {
        return Err(crate::invalid("Cannot continue a line in an empty file."));
    }
    let mut lines = Vec::new();
    let mut length = 0;
    let mut next = None;
    let mut oversized = None;
    // split_inclusive preserves original CRLF and the final newline.
    for (index, line) in content.split_inclusive('\n').enumerate().skip(start) {
        if lines.is_empty() && (line.len() > MAX_PAGE || line_byte_offset.is_some()) {
            let from = line_byte_offset.unwrap_or(0);
            if from >= line.len() || !line.is_char_boundary(from) {
                return Err(crate::invalid(
                    "Line byte offset must be a UTF-8 character boundary before the end of the line.",
                ));
            }
            let end = line.floor_char_boundary(from.saturating_add(MAX_PAGE).min(line.len()));
            debug_assert!(end > from);
            let next_line_byte_offset = (end < line.len()).then_some(end);
            oversized = Some(json!({
                "line": index + 1,
                "bytes": line.len(),
                "excerpt": &line[from..end],
                "line_byte_offset": from,
                "next_line_byte_offset": next_line_byte_offset,
            }));
            // Keep the old next-line cursor for clients that intentionally skip
            // long lines. The fragment cursor is the lossless path.
            next = (index + 1 < total).then_some(index + 2);
            break;
        }
        if lines.len() >= limit || length + line.len() > MAX_PAGE {
            next = Some(index + 1);
            break;
        }
        length += line.len();
        lines.push(line);
    }
    Ok(json!({
        "kind": "text",
        "offset": start + 1,
        "content": lines.concat(),
        "next": next,
        "oversized": oversized,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_exact_line_endings_and_paginates() {
        let page = paginate("\u{feff}first\r\nsecond\nthird", 1, 2, None)
            .unwrap_or_else(|_| panic!("page"));
        assert_eq!(page["content"], "first\r\nsecond\n");
        assert_eq!(page["next"], 3);
        let tail =
            paginate("first\r\nsecond\nthird", -1, 1, None).unwrap_or_else(|_| panic!("tail"));
        assert_eq!(tail["offset"], 3);
        assert_eq!(tail["content"], "third");
        assert!(tail["next"].is_null());
    }

    #[test]
    fn assembles_long_utf8_line_without_losing_line_ending() {
        let long = "x".to_owned() + &"🦀".repeat(6000) + "\r\n";
        let input = long.clone() + "next\n";
        let mut position = None;
        let mut rebuilt = String::new();
        loop {
            let page = paginate(&input, 1, 100, position).unwrap_or_else(|_| panic!("page"));
            assert_eq!(page["oversized"]["line"], 1);
            assert_eq!(page["next"], 2);
            let part = &page["oversized"];
            assert_eq!(part["line_byte_offset"], position.unwrap_or(0));
            rebuilt.push_str(part["excerpt"].as_str().unwrap());
            let Some(next) = part["next_line_byte_offset"].as_u64() else {
                break;
            };
            assert!(next as usize > position.unwrap_or(0));
            position = Some(next as usize);
        }
        assert_eq!(rebuilt, long);
        assert!(paginate(&input, 1, 100, Some(2)).is_err());
        assert!(paginate(&input, 1, 100, Some(long.len())).is_err());
    }
}
