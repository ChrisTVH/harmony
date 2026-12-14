mod hint;

use crate::grammar::Hunk;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct TextError {
    pub(crate) kind: TextErrorKind,
    pub(crate) line: Option<usize>,
    pub(crate) candidate_line: Option<usize>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TextErrorKind {
    InvalidText,
    Mismatch,
    Ambiguous,
    Limit,
}

const BOM: &str = "\u{feff}";
const INVALID_TEXT: TextError = TextError {
    kind: TextErrorKind::InvalidText,
    line: None,
    candidate_line: None,
};

pub(crate) fn apply_with_budget(
    bytes: &[u8],
    hunks: &[Hunk],
    remaining: &mut usize,
    suggest_location: bool,
) -> Result<Vec<u8>, TextError> {
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID_TEXT)?;
    let (bom, body) = text
        .strip_prefix(BOM)
        .map_or(("", text), |body| (BOM, body));
    let mut lines = Vec::new();
    let mut ending = None;
    for line in body.split_inclusive('\n') {
        let content = if let Some(content) = line.strip_suffix('\n') {
            let (content, separator) = content
                .strip_suffix('\r')
                .map_or((content, "\n"), |content| (content, "\r\n"));
            if ending.is_some_and(|previous| previous != separator) {
                return Err(INVALID_TEXT);
            }
            ending = Some(separator);
            content
        } else {
            line
        };
        if content.contains(['\0', '\r']) {
            return Err(INVALID_TEXT);
        }
        lines.push(content);
    }
    if hunks.is_empty() {
        return Ok(bytes.to_vec());
    }

    // Search only the original lines. This cursor also marks what has already
    // been copied or replaced, so later hunks never see an earlier postimage.
    let mut output = Vec::new();
    let mut cursor = 0;
    for hunk in hunks {
        // Charge the whole preimage as a conservative upper bound on the
        // eligible scan, even when EOF or the cursor narrows the search.
        *remaining = remaining.checked_sub(body.len().max(1)).ok_or(TextError {
            kind: TextErrorKind::Limit,
            line: Some(hunk.line),
            candidate_line: None,
        })?;
        let eligible = &lines[cursor..];
        let start = cursor
            + locate(eligible, hunk).map_err(|kind| {
                let candidate_line = if suggest_location && kind == TextErrorKind::Mismatch {
                    hint::find(eligible, hunk).map(|index| cursor + index + 1)
                } else {
                    None
                };
                TextError {
                    kind,
                    line: Some(hunk.line),
                    candidate_line,
                }
            })?;
        output.extend_from_slice(&lines[cursor..start]);
        output.extend(hunk.after.iter().map(String::as_str));
        cursor = start + hunk.before.len();
    }
    output.extend_from_slice(&lines[cursor..]);
    if !body.ends_with('\n') && output.last() == Some(&"") {
        // In bytes, an empty unterminated last line cannot be distinguished
        // from the preceding line's final terminator (or an empty file).
        return Err(TextError {
            kind: TextErrorKind::InvalidText,
            line: hunks.last().map(|hunk| hunk.line),
            candidate_line: None,
        });
    }

    let separator = ending.unwrap_or("\n");
    let mut result = Vec::with_capacity(bytes.len());
    result.extend_from_slice(bom.as_bytes());
    if let Some((first, rest)) = output.split_first() {
        result.extend_from_slice(first.as_bytes());
        for line in rest {
            result.extend_from_slice(separator.as_bytes());
            result.extend_from_slice(line.as_bytes());
        }
        if body.ends_with('\n') {
            result.extend_from_slice(separator.as_bytes());
        }
    }
    Ok(result)
}

fn locate(lines: &[&str], hunk: &Hunk) -> Result<usize, TextErrorKind> {
    let eligible_start = if let Some(anchor) = &hunk.anchor {
        unique(
            lines
                .iter()
                .enumerate()
                .filter_map(|(index, line)| (*line == anchor).then_some(index)),
        )? + 1
    } else {
        0
    };
    let before = &hunk.before;
    if hunk.eof {
        return lines
            .len()
            .checked_sub(before.len())
            .filter(|&start| start >= eligible_start && lines[start..] == before[..])
            .ok_or(TextErrorKind::Mismatch);
    }
    if before.is_empty() || before.len() > lines.len() - eligible_start {
        return Err(TextErrorKind::Mismatch);
    }
    Ok(eligible_start + unique_subsequence(&lines[eligible_start..], before)?)
}

fn unique(mut matches: impl Iterator<Item = usize>) -> Result<usize, TextErrorKind> {
    let first = matches.next().ok_or(TextErrorKind::Mismatch)?;
    if matches.next().is_some() {
        return Err(TextErrorKind::Ambiguous);
    }
    Ok(first)
}

fn unique_subsequence(lines: &[&str], before: &[String]) -> Result<usize, TextErrorKind> {
    // Track proper prefixes that are also suffixes. When a candidate fails,
    // reuse the matches already seen rather than scanning repeated lines again.
    let mut prefix = vec![0; before.len()];
    let mut matched = 0;
    for i in 1..before.len() {
        matched = extend_prefix(&before[i], before, &prefix, matched);
        prefix[i] = matched;
    }
    matched = 0;
    unique(lines.iter().enumerate().filter_map(|(i, line)| {
        matched = extend_prefix(line, before, &prefix, matched);
        if matched == before.len() {
            matched = prefix[matched - 1];
            Some(i + 1 - before.len())
        } else {
            None
        }
    }))
}

fn extend_prefix(line: &str, before: &[String], prefix: &[usize], mut matched: usize) -> usize {
    while matched > 0 && line != before[matched] {
        matched = prefix[matched - 1];
    }
    matched + usize::from(line == before[matched])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grammar::{Action, parse};

    fn apply(bytes: &[u8], hunks: &[Hunk]) -> Result<Vec<u8>, TextError> {
        let mut remaining = usize::MAX;
        apply_with_budget(bytes, hunks, &mut remaining, false)
    }

    fn edit(bytes: &[u8], body: &str) -> Result<Vec<u8>, TextError> {
        let patch = format!("*** Begin Patch\n*** Update File: file\n{body}\n*** End Patch");
        let operations = parse(&patch).unwrap();
        let Action::Update { hunks, .. } = &operations[0].action else {
            unreachable!()
        };
        apply(bytes, hunks)
    }

    fn error(kind: TextErrorKind, line: usize) -> Result<Vec<u8>, TextError> {
        Err(TextError {
            kind,
            line: Some(line),
            candidate_line: None,
        })
    }

    #[test]
    fn preserves_bom_endings_final_newline_and_blank_lines() {
        for (before, after) in [
            (
                &b"\xef\xbb\xbfhead\r\n\r\nold \t\r\nend\r\n"[..],
                &b"\xef\xbb\xbfhead\r\n\r\nnew \r\nend\r\n"[..],
            ),
            (&b"head\n\nold \t\nend\n"[..], &b"head\n\nnew \nend\n"[..]),
            (
                &b"\xef\xbb\xbfhead\r\n\r\nold \t\r\nend"[..],
                &b"\xef\xbb\xbfhead\r\n\r\nnew \r\nend"[..],
            ),
        ] {
            assert_eq!(edit(before, "@@\n \n-old \t\n+new \n end").unwrap(), after);
        }
        assert_eq!(edit(b"only", "@@\n-only\n+new").unwrap(), b"new");
        assert_eq!(edit(b"only\n", "@@\n-only").unwrap(), b"");
        assert_eq!(
            edit(b"\xef\xbb\xbf", "@@\n+first\n+second\n*** End of File").unwrap(),
            b"\xef\xbb\xbffirst\nsecond"
        );
    }

    #[test]
    fn rejects_an_unterminated_empty_last_line_that_cannot_be_encoded() {
        assert_eq!(
            edit(b"head", "@@\n+\n*** End of File"),
            error(TextErrorKind::InvalidText, 3)
        );
    }

    #[test]
    fn rejects_search_work_over_budget() {
        let patch = "*** Begin Patch\n*** Update File: file\n@@\n-a\n+A\n@@\n-b\n+B\n*** End Patch";
        let ops = parse(patch).unwrap();
        let Action::Update { hunks, .. } = &ops[0].action else {
            unreachable!()
        };
        assert_eq!(
            apply_with_budget(b"a\nb\n", hunks, &mut 7, true),
            error(TextErrorKind::Limit, 6)
        );
    }

    #[test]
    fn validates_text_even_without_hunks_and_preserves_accepted_bytes() {
        for bytes in [&b"\xff"[..], b"a\0b", b"a\nb\r\n", b"a\rb", b"a\r"] {
            assert_eq!(
                apply(bytes, &[]),
                Err(TextError {
                    kind: TextErrorKind::InvalidText,
                    line: None,
                    candidate_line: None,
                })
            );
        }
        for bytes in [
            &b""[..],
            b"\xef\xbb\xbf",
            b"\xef\xbb\xbfa\r\n\r\nb",
            b"a\n",
            "é".as_bytes(),
        ] {
            assert_eq!(apply(bytes, &[]).unwrap(), bytes);
        }
    }

    #[test]
    fn requires_exact_unique_match_in_the_eligible_range() {
        assert_eq!(
            edit(b"old\nold\n", "@@\n-old\n+new"),
            error(TextErrorKind::Ambiguous, 3)
        );
        assert_eq!(
            edit(b"old\nold\nold\n", "@@\n-old\n-old\n+new"),
            error(TextErrorKind::Ambiguous, 3)
        );
        assert_eq!(
            edit(b" old\nold \n", "@@\n-old\n+new"),
            error(TextErrorKind::Mismatch, 3)
        );
        assert_eq!(
            edit("“old”\n".as_bytes(), "@@\n-\"old\"\n+new"),
            error(TextErrorKind::Mismatch, 3)
        );
        assert_eq!(
            edit(b"a\na\na\nb\n", "@@\n-a\n-a\n-b\n+new").unwrap(),
            b"a\nnew\n"
        );
        assert_eq!(
            edit(b"old\n anchor \nold\n", "@@  anchor \n-old\n+new").unwrap(),
            b"old\n anchor \nnew\n"
        );
        assert_eq!(
            edit(b"anchor \nold\n", "@@ anchor\n-old\n+new"),
            error(TextErrorKind::Mismatch, 3)
        );
        assert_eq!(
            edit(b"anchor\nold\nanchor\n", "@@ anchor\n-old\n+new"),
            error(TextErrorKind::Ambiguous, 3)
        );
        assert_eq!(
            edit(b"old\nanchor\n", "@@ anchor\n-old\n+new"),
            error(TextErrorKind::Mismatch, 3)
        );
        assert_eq!(
            edit(b"anchor\nold\n", "@@ anchor\n-anchor\n-old\n+new"),
            error(TextErrorKind::Mismatch, 3)
        );
    }

    #[test]
    fn eof_requires_a_suffix_and_allows_insertion_only_at_the_end() {
        assert_eq!(
            edit(b"old\nkeep\n", "@@\n-old\n+new\n*** End of File"),
            error(TextErrorKind::Mismatch, 3)
        );
        assert_eq!(
            edit(b"old\nkeep\nold\n", "@@\n-old\n+new\n*** End of File").unwrap(),
            b"old\nkeep\nnew\n"
        );
        assert_eq!(
            edit(b"head\r\nend\r\n", "@@ head\n+last\n*** End of File").unwrap(),
            b"head\r\nend\r\nlast\r\n"
        );
        assert_eq!(
            edit(b"head\nend", "@@ head\n+last\n*** End of File").unwrap(),
            b"head\nend\nlast"
        );
        assert_eq!(
            edit(b"old\nanchor\n", "@@ anchor\n-old\n+new\n*** End of File"),
            error(TextErrorKind::Mismatch, 3)
        );
    }

    #[test]
    fn hunks_advance_on_the_original_preimage_not_inserted_lines() {
        assert_eq!(
            edit(
                b"anchor\nold\nanchor\nold\n",
                "@@\n-anchor\n-old\n-anchor\n+old\n@@\n-old\n+new"
            )
            .unwrap(),
            b"old\nnew\n"
        );
        assert_eq!(
            edit(b"early\nold\n", "@@\n-old\n+new\n@@\n-new\n+later"),
            error(TextErrorKind::Mismatch, 6)
        );
        assert_eq!(
            edit(b"early\nold\n", "@@\n-old\n+new\n@@\n-early\n+later"),
            error(TextErrorKind::Mismatch, 6)
        );
        assert_eq!(
            edit(
                b"anchor\nunique\nanchor\nold\n",
                "@@\n-unique\n+new\n@@ anchor\n-old\n+later"
            )
            .unwrap(),
            b"anchor\nnew\nanchor\nlater\n"
        );
    }
}
