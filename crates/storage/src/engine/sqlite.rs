use std::{
    ffi::{CStr, c_char, c_int, c_void},
    marker::PhantomData,
    ptr::{NonNull, null, null_mut},
};

use crate::{Error, Result};

enum Db {}
enum Stmt {}

const OK: c_int = 0;
const ROW: c_int = 100;
const DONE: c_int = 101;
const OPEN_CREATE: c_int = 0x0000_0004;
const OPEN_READONLY: c_int = 0x0000_0001;
const OPEN_READWRITE: c_int = 0x0000_0002;
const OPEN_NOFOLLOW: c_int = 0x0100_0000;

#[link(name = "libsqlite3.so.0", kind = "dylib", modifiers = "+verbatim")]
unsafe extern "C" {
    fn sqlite3_libversion_number() -> c_int;
    fn sqlite3_open_v2(
        name: *const c_char,
        db: *mut *mut Db,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close(db: *mut Db) -> c_int;
    fn sqlite3_busy_timeout(db: *mut Db, milliseconds: c_int) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut Db,
        sql: *const c_char,
        n: c_int,
        stmt: *mut *mut Stmt,
        tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut Stmt,
        index: c_int,
        value: *const c_char,
        len: c_int,
        destructor: Option<unsafe extern "C" fn(*mut c_void)>,
    ) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut Stmt, index: c_int, value: i64) -> c_int;
    fn sqlite3_step(stmt: *mut Stmt) -> c_int;
    fn sqlite3_column_text(stmt: *mut Stmt, index: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut Stmt, index: c_int) -> c_int;
    fn sqlite3_column_int64(stmt: *mut Stmt, index: c_int) -> i64;
    fn sqlite3_finalize(stmt: *mut Stmt) -> c_int;
}

pub(crate) enum Param<'a> {
    Text(&'a str),
    Number(i64),
}

pub(crate) struct Connection(NonNull<Db>);

impl Connection {
    pub(crate) fn open(filename: &CStr) -> Result<Self> {
        Self::open_with(filename, OPEN_READWRITE)
    }

    pub(crate) fn in_memory() -> Result<Self> {
        // SQLite opens :memory: without a filesystem path.
        Self::open_with(c":memory:", OPEN_READWRITE | OPEN_CREATE)
    }

    pub(crate) fn read_only(filename: &CStr) -> Result<Self> {
        Self::open_with(filename, OPEN_READONLY)
    }

    fn open_with(filename: &CStr, mode: c_int) -> Result<Self> {
        // SAFETY: the version query has no arguments and does not require an open database.
        if unsafe { sqlite3_libversion_number() } < 3_037_000 {
            return Err(Error::UnsupportedSqlite);
        }
        let mut db = null_mut();
        // SAFETY: filename is NUL-terminated; db is an output pointer. NULL selects the default VFS.
        let code =
            unsafe { sqlite3_open_v2(filename.as_ptr(), &mut db, mode | OPEN_NOFOLLOW, null()) };
        if code != OK {
            if !db.is_null() {
                // SAFETY: SQLite returns a closable handle even for some failed opens.
                unsafe { sqlite3_close(db) };
            }
            return Err(Error::Sqlite(code));
        }
        let conn = Self(NonNull::new(db).ok_or(Error::InvalidDatabase)?);
        // SAFETY: the connection is live and exclusively managed here.
        check(unsafe { sqlite3_busy_timeout(conn.0.as_ptr(), 1_000) })?;
        Ok(conn)
    }

    pub(crate) fn statement<'db, 'params>(
        &'db self,
        sql: &CStr,
        params: &'params [Param<'params>],
    ) -> Result<Statement<'db, 'params>> {
        let mut raw = null_mut();
        // SAFETY: the connection outlives the statement; SQLite consumes this NUL-terminated SQL during prepare.
        check(unsafe {
            sqlite3_prepare_v2(self.0.as_ptr(), sql.as_ptr(), -1, &mut raw, null_mut())
        })?;
        let statement = Statement(
            NonNull::new(raw).ok_or(Error::InvalidDatabase)?,
            PhantomData,
        );
        for (index, param) in (1..).zip(params) {
            let code = match param {
                // SAFETY: the statement borrows params, so SQLite can borrow their text through finalization.
                Param::Text(value) => unsafe {
                    let len = c_int::try_from(value.len()).map_err(|_| Error::Limit)?;
                    sqlite3_bind_text(
                        statement.0.as_ptr(),
                        index,
                        value.as_ptr().cast(),
                        len,
                        None,
                    )
                },
                // SAFETY: SQLite copies this scalar into the live statement.
                Param::Number(value) => unsafe {
                    sqlite3_bind_int64(statement.0.as_ptr(), index, *value)
                },
            };
            check(code)?;
        }
        Ok(statement)
    }

    pub(crate) fn execute(&self, sql: &CStr) -> Result<()> {
        let mut statement = self.statement(sql, &[])?;
        while statement.step()?.is_some() {}
        Ok(())
    }

    pub(crate) fn number(&self, sql: &CStr) -> Result<i64> {
        self.statement(sql, &[])?
            .step()?
            .map(|row| row.number(0))
            .ok_or(Error::InvalidDatabase)
    }

    pub(crate) fn transaction<T>(&self, run: impl FnOnce() -> Result<T>) -> Result<T> {
        self.in_transaction(c"BEGIN IMMEDIATE", run)
    }

    pub(crate) fn read_transaction<T>(&self, run: impl FnOnce() -> Result<T>) -> Result<T> {
        self.in_transaction(c"BEGIN", run)
    }

    fn in_transaction<T>(&self, begin: &CStr, run: impl FnOnce() -> Result<T>) -> Result<T> {
        self.execute(begin)?;
        let mut transaction = Transaction {
            connection: self,
            committed: false,
        };
        let result = run()?;
        self.execute(c"COMMIT")?;
        transaction.committed = true;
        Ok(result)
    }
}

struct Transaction<'a> {
    connection: &'a Connection,
    committed: bool,
}

impl Drop for Transaction<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.connection.execute(c"ROLLBACK");
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        // SAFETY: all statements borrow the connection and have already been finalized.
        unsafe { sqlite3_close(self.0.as_ptr()) };
    }
}

pub(crate) struct Statement<'db, 'params>(
    NonNull<Stmt>,
    PhantomData<(&'db Connection, &'params str)>,
);

impl Statement<'_, '_> {
    pub(crate) fn step(&mut self) -> Result<Option<Row<'_>>> {
        // SAFETY: the prepared statement and its bound inputs are alive.
        match unsafe { sqlite3_step(self.0.as_ptr()) } {
            ROW => Ok(Some(Row(self.0, PhantomData))),
            DONE => Ok(None),
            code => Err(Error::Sqlite(code)),
        }
    }
}

impl Drop for Statement<'_, '_> {
    fn drop(&mut self) {
        // SAFETY: this is the unique owner and all borrowed rows are gone.
        unsafe { sqlite3_finalize(self.0.as_ptr()) };
    }
}

pub(crate) struct Row<'a>(NonNull<Stmt>, PhantomData<&'a mut Stmt>);

impl Row<'_> {
    pub(crate) fn text(&self, index: c_int, limit: usize) -> Result<String> {
        // SAFETY: this row keeps the statement positioned; reading bytes does not invalidate this text.
        let ptr = unsafe { sqlite3_column_text(self.0.as_ptr(), index) };
        let len = usize::try_from(unsafe { sqlite3_column_bytes(self.0.as_ptr(), index) })
            .map_err(|_| Error::InvalidDatabase)?;
        if ptr.is_null() || len > limit {
            return Err(Error::InvalidDatabase);
        }
        // SAFETY: SQLite provides len bytes until the next step; copy before returning.
        let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
        String::from_utf8(bytes.to_vec()).map_err(|_| Error::InvalidDatabase)
    }

    pub(crate) fn number(&self, index: c_int) -> i64 {
        // SAFETY: this row keeps the live statement positioned.
        unsafe { sqlite3_column_int64(self.0.as_ptr(), index) }
    }
}

fn check(code: c_int) -> Result<()> {
    if code == OK {
        Ok(())
    } else {
        Err(Error::Sqlite(code))
    }
}
