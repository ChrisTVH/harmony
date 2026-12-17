//! Exact-row recovery for the operator Memory brokers. Normal reads still
//! require a well-formed revision; malformed data never becomes a Record.
use crate::{Error, Key, Records, Result, engine::sqlite::Param};

pub struct RecoveryRow<'a> {
    records: &'a Records<'a>,
    key: Key,
    revision_hex: String,
    value_hex: String,
}

impl Records<'_> {
    pub fn memory_recovery_row(&self, key: &Key) -> Result<Option<RecoveryRow<'_>>> {
        if !matches!(self.domain, "memory" | "project_memory") {
            return Err(Error::InvalidKey);
        }
        let params = [
            Param::Text(self.domain),
            Param::Text(self.project),
            Param::Text(key.as_str()),
        ];
        let mut statement = self.connection.statement(
            c"SELECT hex(revision), hex(value) FROM records
              WHERE domain=?1 AND project=?2 AND key=?3",
            &params,
        )?;
        statement
            .step()?
            .map(|row| {
                Ok(RecoveryRow {
                    records: self,
                    key: key.clone(),
                    // A damaged revision can still satisfy length(TEXT)=32 with multibyte characters.
                    revision_hex: row.text(0, 2 * 32 * 4)?,
                    value_hex: row.text(1, 2 * self.value_limit)?,
                })
            })
            .transpose()
    }
}

impl RecoveryRow<'_> {
    /// Bind an opaque review token to the exact scope and stored bytes.
    pub fn feed_digest(&self, mut update: impl FnMut(&[u8])) {
        for part in [
            self.records.domain,
            self.records.project,
            self.key.as_str(),
            &self.revision_hex,
            &self.value_hex,
        ] {
            update(&(part.len() as u64).to_be_bytes());
            update(part.as_bytes());
        }
    }

    /// The broker revalidates approval in its writer transaction first.
    pub fn remove(self) -> Result<()> {
        let params = [
            Param::Text(self.records.domain),
            Param::Text(self.records.project),
            Param::Text(self.key.as_str()),
            Param::Text(&self.revision_hex),
            Param::Text(&self.value_hex),
        ];
        let mut statement = self.records.connection.statement(
            c"DELETE FROM records WHERE domain=?1 AND project=?2 AND key=?3
              AND hex(revision)=?4 AND hex(value)=?5 RETURNING 1",
            &params,
        )?;
        statement.step()?.ok_or(Error::Conflict)?;
        if statement.step()?.is_some() {
            return Err(Error::InvalidDatabase);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MemoryStore, memory::support};

    #[test]
    fn malformed_revision_can_be_removed_only_for_the_exact_reviewed_bytes() {
        let home = support::Home::new();
        let db = MemoryStore::open(home.path()).unwrap();
        let records = db.memory();
        let key = Key::parse("sealed-detail").unwrap();
        db.0.execute(c"INSERT INTO records VALUES ('memory','','sealed-detail','fixture',replace(hex(zeroblob(16)),'0','x'))").unwrap();
        assert!(matches!(records.get(&key), Err(Error::InvalidRevision)));
        let row = records.memory_recovery_row(&key).unwrap().unwrap();
        db.0.execute(c"UPDATE records SET value='changed' WHERE key='sealed-detail'")
            .unwrap();
        assert!(matches!(row.remove(), Err(Error::Conflict)));
        records
            .atomic(|| {
                records
                    .memory_recovery_row(&key)?
                    .ok_or(Error::Conflict)?
                    .remove()
            })
            .unwrap();
        assert!(records.get(&key).unwrap().is_none());
    }
}
