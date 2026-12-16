//! Transient FTS projection of the verified Memory catalogue.
use crate::{
    Error, Key, Result, SearchHit, SearchQuery,
    engine::{
        search::query,
        sqlite::{Connection, Param},
    },
};
/// Only for small, already-validated catalogues. The index and source vanish
/// with the connection and never write to the operator database or disk.
pub fn search_ephemeral<'a>(
    records: impl IntoIterator<Item = (&'a Key, &'a str, &'a str)>,
    search: &SearchQuery,
) -> Result<Vec<SearchHit>> {
    let db = Connection::in_memory()?;
    db.execute(c"PRAGMA temp_store=MEMORY")?;
    db.execute(c"CREATE VIRTUAL TABLE documents USING fts5(key UNINDEXED, title, body, tokenize='unicode61 remove_diacritics 2')")
        .map_err(|_| Error::MissingFts5)?;
    for (key, title, body) in records {
        let params = [
            Param::Text(key.as_str()),
            Param::Text(title),
            Param::Text(body),
        ];
        db.statement(
            c"INSERT INTO documents(key, title, body) VALUES(?1, ?2, ?3)",
            &params,
        )?
        .step()?;
    }
    query(
        &db,
        c"SELECT key, title, substr(snippet(documents,-1,'','','…',12),1,240)
        FROM documents WHERE documents MATCH ?1 ORDER BY rank, key LIMIT 10",
        search,
    )
}
