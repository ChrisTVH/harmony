//! Suggest a location after exact matching fails. Never returns a replacement.
use crate::grammar::Hunk;

use super::{unique, unique_subsequence};

const MAX_BYTES: usize = 128 * 1024;
const MAX_LINES: usize = 8 * 1024;

fn normalize(line: &str) -> String {
    line.trim()
        .chars()
        .map(|c| match c {
            '‘' | '’' => '\'',
            '“' | '”' => '"',
            '‐' | '‑' | '–' | '—' | '−' => '-',
            '\u{a0}' | '\u{2009}' | '\u{202f}' => ' ',
            _ => c,
        })
        .collect()
}

pub(super) fn find(lines: &[&str], hunk: &Hunk) -> Option<usize> {
    if hunk.before.is_empty() || hunk.before.len() > lines.len() || lines.len() > MAX_LINES {
        return None;
    }
    let bytes = lines.iter().map(|l| l.len()).sum::<usize>()
        + hunk.before.iter().map(|l| l.len()).sum::<usize>()
        + hunk.anchor.as_ref().map_or(0, String::len);
    if bytes > MAX_BYTES {
        return None;
    }
    let normalized = lines.iter().map(|line| normalize(line)).collect::<Vec<_>>();
    let start = match &hunk.anchor {
        Some(anchor) => {
            let anchor = normalize(anchor);
            unique(
                normalized
                    .iter()
                    .enumerate()
                    .filter_map(|(i, line)| (line == &anchor).then_some(i)),
            )
            .ok()?
                + 1
        }
        None => 0,
    };
    let pattern = hunk
        .before
        .iter()
        .map(|line| normalize(line))
        .collect::<Vec<_>>();
    if hunk.eof {
        let index = lines.len().checked_sub(pattern.len())?;
        return (index >= start && normalized[index..] == pattern).then_some(index);
    }
    let eligible = normalized[start..]
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    unique_subsequence(&eligible, &pattern)
        .ok()
        .map(|i| i + start)
}
