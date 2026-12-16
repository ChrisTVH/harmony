//! Fixed FTS grammar and bounded results, shared by the two storage domains.
use std::ffi::CStr;

use super::sqlite::{Connection, Param};
use crate::{Error, Key, Result};

pub struct SearchQuery(String);

impl SearchQuery {
    pub fn parse(text: &str) -> Result<Self> {
        if text.len() > 512 {
            return Err(Error::InvalidSearch);
        }
        let mut terms = Vec::new();
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if !ch.is_alphanumeric() {
                continue;
            }
            let mut word = String::from(ch);
            while chars
                .peek()
                .is_some_and(|ch| ch.is_alphanumeric() || matches!(ch, '\u{0300}'..='\u{036f}'))
            {
                word.push(chars.next().expect("peeked character"));
            }
            // Only a trailing '*' on a word of at least three letters/digits
            // is an operator; all other punctuation is only a separator.
            let prefix = chars.peek() == Some(&'*')
                && word.chars().filter(|c| c.is_alphanumeric()).count() >= 3;
            terms.push(format!("\"{word}\"{}", if prefix { "*" } else { "" }));
            if terms.len() > 16 {
                return Err(Error::InvalidSearch);
            }
        }
        if terms.is_empty() {
            return Err(Error::InvalidSearch);
        }
        Ok(Self(terms.join(" AND ")))
    }
}

#[derive(Debug)]
pub struct SearchHit {
    pub key: Key,
    pub title: String,
    pub snippet: String,
}

/// Probe actual compiled support without touching an operator database.
pub fn verify_fts5() -> Result<()> {
    Connection::in_memory()?
        .execute(c"CREATE VIRTUAL TABLE probe USING fts5(title, tokenize='unicode61 remove_diacritics 2')")
        .map_err(|_| Error::MissingFts5)
}

pub(crate) fn query(db: &Connection, sql: &CStr, search: &SearchQuery) -> Result<Vec<SearchHit>> {
    query_scoped(db, sql, search, None)
}

pub(crate) fn query_scoped(
    db: &Connection,
    sql: &CStr,
    search: &SearchQuery,
    scope: Option<&str>,
) -> Result<Vec<SearchHit>> {
    let params = [
        Param::Text(&search.0),
        Param::Text(scope.unwrap_or_default()),
    ];
    let mut stmt = db.statement(
        sql,
        if scope.is_some() {
            &params
        } else {
            &params[..1]
        },
    )?;
    let mut results = Vec::new();
    while let Some(row) = stmt.step()? {
        results.push(SearchHit {
            key: Key::parse(&row.text(0, 64)?)?,
            title: row.text(1, 1024)?,
            snippet: row.text(2, 1024)?.chars().take(240).collect(),
        });
    }
    Ok(results)
}
