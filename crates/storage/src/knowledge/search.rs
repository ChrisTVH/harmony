//! Project FTS has no content table of its own. A view selects only active
//! note/task/plan text; evidence, credentials and other tool results are not a
//! source. TEMP triggers are installed on each trusted writer connection.
use std::{ffi::CStr, sync::OnceLock};

use crate::{
    Error, Key, Result, SearchHit, SearchQuery,
    engine::{search::query_scoped, sqlite::Connection},
};

const VIEW: &CStr = c"CREATE VIEW knowledge_search_content AS
    SELECT id, key, json_extract(value,'$.content.title') AS title,
        json_extract(value,'$.content.body') AS body
    FROM records WHERE archived=0
        AND (key GLOB 'note-*' OR key GLOB 'task-*' OR key GLOB 'plan-*')
        AND CASE WHEN json_valid(value) THEN
            json_type(value,'$.content.title')='text' AND json_type(value,'$.content.body')='text'
            ELSE 0 END";
const INDEX: &CStr = c"CREATE VIRTUAL TABLE knowledge_fts USING fts5(
    title, body, content='knowledge_search_content', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2')";

pub(super) fn verify() -> Result<()> {
    static FTS: OnceLock<bool> = OnceLock::new();
    if *FTS.get_or_init(|| {
        (|| {
            let db = Connection::in_memory()?;
            db.execute(c"CREATE VIRTUAL TABLE knowledge_fts USING fts5(title, tokenize='unicode61 remove_diacritics 2')")?;
            secure_delete(&db)
        })().is_ok()
    }) {
        Ok(())
    } else {
        Err(Error::MissingFts5)
    }
}

pub(super) fn create(db: &Connection) -> Result<()> {
    db.execute(VIEW)?;
    db.execute(INDEX)?;
    secure_delete(db)
}

pub(super) fn secure_delete(db: &Connection) -> Result<()> {
    // FTS5 secure-delete is distinct from the database PRAGMA; it removes old
    // term postings rather than merely marking them deleted. Requires 3.42+.
    db.execute(c"INSERT INTO knowledge_fts(knowledge_fts,rank) VALUES('secure-delete',1)")
        .map_err(|error| {
            if matches!(error, Error::Sqlite(1)) {
                Error::MissingFts5
            } else {
                error
            }
        })
}

type SchemaEntry = (String, String, String, String);

fn schema(db: &Connection) -> Result<Vec<SchemaEntry>> {
    let mut stmt = db.statement(
        c"SELECT type,name,tbl_name,coalesce(sql,'')
        FROM main.sqlite_schema ORDER BY type,name LIMIT 24",
        &[],
    )?;
    let mut rows = Vec::new();
    while let Some(row) = stmt.step()? {
        rows.push((
            row.text(0, 32)?,
            row.text(1, 64)?,
            row.text(2, 64)?,
            row.text(3, 4096)?,
        ));
    }
    Ok(rows)
}

pub(super) fn validate(
    db: &Connection,
    records: &CStr,
    archive: Option<fn(&Connection) -> Result<()>>,
) -> Result<()> {
    // Compare actual declarations against the same library's output. Never
    // trust SQL from an existing database or cache an unchecked structure.
    static LEGACY: OnceLock<Vec<SchemaEntry>> = OnceLock::new();
    static CURRENT: OnceLock<Vec<SchemaEntry>> = OnceLock::new();
    let cache = if archive.is_some() { &CURRENT } else { &LEGACY };
    let expected = match cache.get() {
        Some(expected) => expected,
        None => {
            let reference = Connection::in_memory()?;
            reference.execute(records)?;
            create(&reference)?;
            if let Some(upgrade) = archive {
                upgrade(&reference)?;
            }
            let reference = schema(&reference)?;
            cache.get_or_init(|| reference)
        }
    };
    if &schema(db)? != expected {
        return Err(Error::InvalidDatabase);
    }
    Ok(())
}

pub(super) fn attach_writer(db: &Connection) -> Result<()> {
    // FTS5 inside TEMP triggers works with trusted_schema=OFF. Persistent
    // triggers would require trusting schema SQL on some SQLite releases.
    db.execute(
        c"CREATE TEMP TRIGGER knowledge_fts_remove BEFORE DELETE ON main.records BEGIN
        INSERT INTO knowledge_fts(knowledge_fts,rowid,title,body)
        SELECT 'delete',id,title,body FROM knowledge_search_content WHERE id=old.id;
    END",
    )?;
    db.execute(c"CREATE TEMP TRIGGER knowledge_fts_replace BEFORE UPDATE OF value,archived,key ON main.records BEGIN
        INSERT INTO knowledge_fts(knowledge_fts,rowid,title,body)
        SELECT 'delete',id,title,body FROM knowledge_search_content WHERE id=old.id;
    END")?;
    db.execute(
        c"CREATE TEMP TRIGGER knowledge_fts_add AFTER INSERT ON main.records BEGIN
        INSERT INTO knowledge_fts(rowid,title,body)
        SELECT id,title,body FROM knowledge_search_content WHERE id=new.id;
    END",
    )?;
    db.execute(c"CREATE TEMP TRIGGER knowledge_fts_refresh AFTER UPDATE OF value,archived,key ON main.records BEGIN
        INSERT INTO knowledge_fts(rowid,title,body)
        SELECT id,title,body FROM knowledge_search_content WHERE id=new.id;
    END")
}

pub(super) fn find(
    db: &Connection,
    search: &SearchQuery,
    allowed: Option<&[Key]>,
) -> Result<Vec<SearchHit>> {
    // Key's closed ASCII grammar cannot contain JSON string delimiters.
    // Binding a single list also avoids SQLite's host-parameter limit.
    let scope = allowed.map_or_else(String::new, |keys| {
        let items: Vec<_> = keys
            .iter()
            .map(|key| format!("\"{}\"", key.as_str()))
            .collect();
        format!("[{}]", items.join(","))
    });
    // Mark matches with reserved control bytes, then clip around the first
    // match before passing text across FFI. Neither marker leaves SQLite.
    query_scoped(
        db,
        c"WITH hits AS MATERIALIZED (
            SELECT c.key,c.title,rank AS score,snippet(knowledge_fts,-1,char(1),char(2),'…',12) AS excerpt
            FROM knowledge_fts JOIN knowledge_search_content AS c ON c.id=knowledge_fts.rowid
            WHERE knowledge_fts MATCH ?1
              AND (?2='' OR c.key IN (SELECT value FROM json_each(nullif(?2,''))))
            ORDER BY score,c.key LIMIT 10
        ), windows AS (
            SELECT *,max(1,instr(excerpt,char(1))-60) AS start FROM hits
        )
        SELECT key,title,
            CASE WHEN start>1 THEN '…' ELSE '' END ||
            replace(replace(substr(excerpt,start,238),char(1),''),char(2),'') ||
            CASE WHEN length(excerpt)>=start+238 THEN '…' ELSE '' END
        FROM windows ORDER BY score,key",
        search,
        Some(&scope),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privileges_stay_off_and_rebuild_repairs_actual_index_drift() {
        let db = Connection::in_memory().unwrap();
        db.execute(c"PRAGMA trusted_schema=OFF").unwrap();
        db.execute(c"CREATE TABLE records(id INTEGER PRIMARY KEY, key TEXT, value TEXT, archived INTEGER NOT NULL DEFAULT 0)").unwrap();
        create(&db).unwrap();
        // Simulate a writer that bypassed Harmony and its TEMP triggers.
        db.execute(c"INSERT INTO records(key,value) VALUES('note-first','{\"content\":{\"title\":\"Plan\",\"body\":\"desincronizado\"}}')").unwrap();
        let search = SearchQuery::parse("desincronizado").unwrap();
        let integrity =
            c"INSERT INTO knowledge_fts(knowledge_fts,rank) VALUES('integrity-check',1)";
        assert!(db.execute(integrity).is_err());
        assert!(find(&db, &search, None).unwrap().is_empty());
        db.execute(c"INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild')")
            .unwrap();
        db.execute(integrity).unwrap();
        assert_eq!(find(&db, &search, None).unwrap().len(), 1);
        attach_writer(&db).unwrap();
        db.execute(c"UPDATE records SET archived=1").unwrap();
        db.execute(integrity).unwrap();
        assert!(find(&db, &search, None).unwrap().is_empty());
        db.execute(c"DELETE FROM records").unwrap();
        db.execute(integrity).unwrap();
        assert_eq!(db.number(c"PRAGMA trusted_schema").unwrap(), 0);
    }
}
