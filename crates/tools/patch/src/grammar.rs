//! Pure grammar for Harmony patch directives. No workspace access.

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ParseError {
    pub(crate) line: usize,
    pub(crate) message: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Operation {
    pub(crate) line: usize,
    pub(crate) path: String,
    pub(crate) action: Action,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Add(Vec<String>),
    Delete,
    Update {
        to: Option<String>,
        hunks: Vec<Hunk>,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Hunk {
    pub(crate) line: usize,
    pub(crate) anchor: Option<String>,
    pub(crate) before: Vec<String>,
    pub(crate) after: Vec<String>,
    pub(crate) eof: bool,
}

const BEGIN: &str = "*** Begin Patch";
const END: &str = "*** End Patch";
const EOF: &str = "*** End of File";
const ADD: &str = "*** Add File: ";
const DELETE: &str = "*** Delete File: ";
const UPDATE: &str = "*** Update File: ";
const MOVE: &str = "*** Move to: ";

pub(crate) fn parse(s: &str) -> Result<Vec<Operation>, ParseError> {
    let lines: Vec<_> = s.lines().collect();
    if let Some(invalid) = lines.iter().position(|line| line.contains(['\r', '\0'])) {
        return Err(ParseError {
            line: invalid + 1,
            message: "invalid patch text",
        });
    }
    let mut parser = Parser { lines, cursor: 0 };
    if !parser.consume(BEGIN) {
        return Err(parser.error("expected *** Begin Patch"));
    }
    if parser.peek() == Some(END) {
        return Err(parser.error("expected a file operation"));
    }

    let mut operations = Vec::new();
    while !parser.consume(END) {
        operations.push(parser.operation()?);
    }
    if parser.peek().is_some() {
        return Err(parser.error("unexpected text after *** End Patch"));
    }
    Ok(operations)
}

struct Parser<'a> {
    lines: Vec<&'a str>,
    cursor: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a str> {
        self.lines.get(self.cursor).copied()
    }

    fn consume(&mut self, marker: &str) -> bool {
        if self.peek() != Some(marker) {
            return false;
        }
        self.cursor += 1;
        true
    }

    fn error(&self, message: &'static str) -> ParseError {
        ParseError {
            line: self.cursor + 1,
            message,
        }
    }

    fn path(&mut self, value: &str) -> Result<String, ParseError> {
        if value.is_empty() {
            return Err(self.error("missing file path"));
        }
        self.cursor += 1;
        Ok(value.to_owned())
    }

    fn operation(&mut self) -> Result<Operation, ParseError> {
        let line = self.cursor + 1;
        let header = self
            .peek()
            .ok_or_else(|| self.error("expected *** End Patch"))?;
        let (path, action) = if let Some(path) = header.strip_prefix(ADD) {
            let path = self.path(path)?;
            let mut added = Vec::new();
            while let Some(content) = self.peek().and_then(|line| line.strip_prefix('+')) {
                added.push(content.to_owned());
                self.cursor += 1;
            }
            (path, Action::Add(added))
        } else if let Some(path) = header.strip_prefix(DELETE) {
            (self.path(path)?, Action::Delete)
        } else if let Some(path) = header.strip_prefix(UPDATE) {
            (self.path(path)?, self.update()?)
        } else {
            return Err(self.error("expected a file operation or *** End Patch"));
        };
        Ok(Operation { line, path, action })
    }

    fn update(&mut self) -> Result<Action, ParseError> {
        let to = self
            .peek()
            .and_then(|line| line.strip_prefix(MOVE))
            .map(|path| self.path(path))
            .transpose()?;
        let mut hunks = Vec::new();
        while let Some(header) = self.peek() {
            let anchor = if header == "@@" {
                None
            } else if let Some(anchor) = header.strip_prefix("@@ ").filter(|s| !s.is_empty()) {
                Some(anchor.to_owned())
            } else {
                break;
            };
            hunks.push(self.hunk(anchor)?);
        }
        if to.is_none() && hunks.is_empty() {
            return Err(self.error("expected an explicit hunk header"));
        }
        Ok(Action::Update { to, hunks })
    }

    fn hunk(&mut self, anchor: Option<String>) -> Result<Hunk, ParseError> {
        let line = self.cursor + 1;
        self.cursor += 1;
        let mut before = Vec::new();
        let mut after = Vec::new();
        while let Some(content) = self.peek() {
            match content.as_bytes().first() {
                Some(b' ') => {
                    before.push(content[1..].to_owned());
                    after.push(content[1..].to_owned());
                }
                Some(b'-') => before.push(content[1..].to_owned()),
                Some(b'+') => after.push(content[1..].to_owned()),
                _ => break,
            }
            self.cursor += 1;
        }
        let eof = self.consume(EOF);
        if before.is_empty() {
            let message = if after.is_empty() {
                Some("empty hunk")
            } else if !eof {
                Some("insertion-only hunk requires *** End of File")
            } else {
                None
            };
            if let Some(message) = message {
                return Err(ParseError { line, message });
            }
        }
        Ok(Hunk {
            line,
            anchor,
            before,
            after,
            eof,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multiple_operations_and_hunks_with_crlf_and_exact_text() {
        let patch = "*** Begin Patch\r\n\
                     *** Add File: ./new file \r\n+  one \t\r\n+\r\n\
                     *** Update File: old\r\n*** Move to: ../target\r\n\
                     @@  anchor \r\n  context \r\n-old \r\n+ new\r\n\
                     @@\r\n+\r\n*** End of File\r\n\
                     *** Delete File: gone\r\n*** End Patch\r\n";
        let ops = parse(patch).unwrap();
        assert_eq!(
            ops,
            [
                Operation {
                    line: 2,
                    path: "./new file ".into(),
                    action: Action::Add(vec!["  one \t".into(), "".into()])
                },
                Operation {
                    line: 5,
                    path: "old".into(),
                    action: Action::Update {
                        to: Some("../target".into()),
                        hunks: vec![
                            Hunk {
                                line: 7,
                                anchor: Some(" anchor ".into()),
                                before: vec![" context ".into(), "old ".into()],
                                after: vec![" context ".into(), " new".into()],
                                eof: false
                            },
                            Hunk {
                                line: 11,
                                anchor: None,
                                before: vec![],
                                after: vec!["".into()],
                                eof: true
                            },
                        ]
                    }
                },
                Operation {
                    line: 14,
                    path: "gone".into(),
                    action: Action::Delete
                },
            ]
        );
    }

    #[test]
    fn allows_pure_move_and_empty_add_without_a_patch_final_newline() {
        let patch = "*** Begin Patch\n*** Update File: /old\n*** Move to: /new\n*** Add File: empty\n*** End Patch";
        let ops = parse(patch).unwrap();
        assert_eq!(
            ops,
            [
                Operation {
                    line: 2,
                    path: "/old".into(),
                    action: Action::Update {
                        to: Some("/new".into()),
                        hunks: vec![]
                    }
                },
                Operation {
                    line: 4,
                    path: "empty".into(),
                    action: Action::Add(vec![])
                },
            ]
        );
    }

    #[test]
    fn rejects_incompatible_dialect_with_one_based_source_lines() {
        for (patch, line, message) in [
            ("", 1, "expected *** Begin Patch"),
            (
                "apply_patch <<'PATCH'\n*** Begin Patch\n*** Delete File: a\n*** End Patch\nPATCH",
                1,
                "expected *** Begin Patch",
            ),
            (
                "<environment>\n*** Begin Patch\n*** Delete File: a\n*** End Patch",
                1,
                "expected *** Begin Patch",
            ),
            (
                "*** Begin Patch\n*** End Patch",
                2,
                "expected a file operation",
            ),
            (
                "*** Begin Patch\n*** Add File: \n*** End Patch",
                2,
                "missing file path",
            ),
            (
                "*** Begin Patch\n*** Add File: a\n unprefixed\n*** End Patch",
                3,
                "expected a file operation or *** End Patch",
            ),
            (
                "*** Begin Patch\n*** Delete File: a\n+text\n*** End Patch",
                3,
                "expected a file operation or *** End Patch",
            ),
            (
                "*** Begin Patch\n*** Update File: a\n-old\n+new\n*** End Patch",
                3,
                "expected an explicit hunk header",
            ),
            (
                "*** Begin Patch\n*** Update File: a\n*** End Patch",
                3,
                "expected an explicit hunk header",
            ),
            (
                "*** Begin Patch\n*** Update File: a\n*** Move to: \n*** End Patch",
                3,
                "missing file path",
            ),
            (
                "*** Begin Patch\n*** Update File: a\n@@\n+new\n*** End Patch",
                3,
                "insertion-only hunk requires *** End of File",
            ),
            (
                "*** Begin Patch\n*** Update File: a\n@@\n*** End of File\n*** End Patch",
                3,
                "empty hunk",
            ),
            (
                "*** Begin Patch\n*** Update File: a\n@@\n-old\n*** End of File\n+new\n*** End Patch",
                6,
                "expected a file operation or *** End Patch",
            ),
            (
                "*** Begin Patch\n*** Delete File: a\n*** End Patch\n\n",
                4,
                "unexpected text after *** End Patch",
            ),
            (
                "*** Begin Patch\n*** Delete File: a\n",
                3,
                "expected *** End Patch",
            ),
            (
                "*** Begin Patch\n*** Add File: a\n+x\ry\n*** End Patch",
                3,
                "invalid patch text",
            ),
            (
                "*** Begin Patch\n*** Add File: a\n+x\0y\n*** End Patch",
                3,
                "invalid patch text",
            ),
        ] {
            assert_eq!(parse(patch), Err(ParseError { line, message }), "{patch:?}");
        }
    }
}
