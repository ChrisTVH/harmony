//! Project the parser's internal representation onto a syntax-only report.

use serde::Serialize;

use crate::grammar;

pub const MAX_OPERATIONS: usize = 128;

#[derive(Debug, PartialEq, Eq)]
pub enum SyntaxError {
    Invalid { line: usize, message: &'static str },
    TooManyOperations,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SyntaxReport {
    pub operations: Vec<SyntaxOperation>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SyntaxOperation {
    pub line: usize,
    /// Raw directive text; this path has not been resolved or authorized.
    pub path: String,
    #[serde(flatten)]
    pub action: SyntaxAction,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SyntaxAction {
    Add,
    Delete,
    Update { hunks: usize },
    Move { to: String, hunks: usize },
}

impl From<grammar::Operation> for SyntaxOperation {
    fn from(operation: grammar::Operation) -> Self {
        let action = match operation.action {
            grammar::Action::Add(_) => SyntaxAction::Add,
            grammar::Action::Delete => SyntaxAction::Delete,
            grammar::Action::Update { to: None, hunks } => {
                SyntaxAction::Update { hunks: hunks.len() }
            }
            grammar::Action::Update {
                to: Some(to),
                hunks,
            } => SyntaxAction::Move {
                to,
                hunks: hunks.len(),
            },
        };
        Self {
            line: operation.line,
            path: operation.path,
            action,
        }
    }
}

/// Inspect grammar and list the directives in input order. This never resolves
/// paths, reads preimages, or checks whether a directive can be applied.
pub fn inspect(patch_text: &str) -> Result<SyntaxReport, SyntaxError> {
    let operations = grammar::parse(patch_text).map_err(|error| SyntaxError::Invalid {
        line: error.line,
        message: error.message,
    })?;
    if operations.len() > MAX_OPERATIONS {
        return Err(SyntaxError::TooManyOperations);
    }
    Ok(SyntaxReport {
        operations: operations.into_iter().map(SyntaxOperation::from).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_syntax_without_workspace_or_protocol_envelope() {
        let report = inspect(concat!(
            "*** Begin Patch\n",
            "*** Update File: ./dir with spaces/old.txt\n",
            "*** Move to: ./dir with spaces/new.txt\n",
            "@@\n",
            "-a preimage that is never read\n",
            "+contents excluded from the report\n",
            "*** End Patch",
        ))
        .unwrap();
        assert_eq!(
            report.operations,
            [SyntaxOperation {
                line: 2,
                path: "./dir with spaces/old.txt".into(),
                action: SyntaxAction::Move {
                    to: "./dir with spaces/new.txt".into(),
                    hunks: 1,
                },
            }]
        );
        assert!(matches!(
            inspect("*** Begin Patch\n*** End Patch"),
            Err(SyntaxError::Invalid { line: 2, .. })
        ));
    }
}
