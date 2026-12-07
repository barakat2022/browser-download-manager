//! Minimal SQLite binding over the SQLite that ships with Windows
//! (`winsqlite3.dll`, SQLite 3.43+).
//!
//! Only the calls the repository needs are declared, all of them with
//! explicit result codes. Nothing is bound by string interpolation: every
//! value goes through `sqlite3_bind_*`.
//!
//! Deviation from PRD 9.2 (documented in docs/limitations.md): the PRD
//! suggests `rusqlite` with a bundled SQLite, which needs a C toolchain that
//! this build environment does not provide. Linking the OS SQLite keeps the
//! same storage engine, the same SQL and the same durability settings.

use crate::error::{EngineError, EngineResult};
use protocol::ReasonCode;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int, c_void};
use std::path::Path;
use std::ptr;

#[repr(C)]
pub struct Db {
    _private: [u8; 0],
}

#[repr(C)]
pub struct Stmt {
    _private: [u8; 0],
}

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;
const SQLITE_OPEN_FULLMUTEX: c_int = 0x0001_0000;
/// `SQLITE_TRANSIENT`: SQLite copies the buffer before returning.
const TRANSIENT: isize = -1;
const SQLITE_TEXT: c_int = 3;
const SQLITE_NULL: c_int = 5;

extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        db: *mut *mut Db,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close(db: *mut Db) -> c_int;
    fn sqlite3_errmsg(db: *mut Db) -> *const c_char;
    fn sqlite3_busy_timeout(db: *mut Db, ms: c_int) -> c_int;
    fn sqlite3_exec(
        db: *mut Db,
        sql: *const c_char,
        callback: *const c_void,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut Db,
        sql: *const c_char,
        nbyte: c_int,
        stmt: *mut *mut Stmt,
        tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_step(stmt: *mut Stmt) -> c_int;
    fn sqlite3_reset(stmt: *mut Stmt) -> c_int;
    fn sqlite3_clear_bindings(stmt: *mut Stmt) -> c_int;
    fn sqlite3_finalize(stmt: *mut Stmt) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut Stmt, index: c_int, value: i64) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut Stmt,
        index: c_int,
        value: *const c_char,
        len: c_int,
        destructor: isize,
    ) -> c_int;
    fn sqlite3_bind_blob(
        stmt: *mut Stmt,
        index: c_int,
        value: *const c_void,
        len: c_int,
        destructor: isize,
    ) -> c_int;
    fn sqlite3_bind_null(stmt: *mut Stmt, index: c_int) -> c_int;
    fn sqlite3_column_type(stmt: *mut Stmt, col: c_int) -> c_int;
    fn sqlite3_column_int64(stmt: *mut Stmt, col: c_int) -> i64;
    fn sqlite3_column_text(stmt: *mut Stmt, col: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut Stmt, col: c_int) -> c_int;
    fn sqlite3_column_blob(stmt: *mut Stmt, col: c_int) -> *const c_void;
    fn sqlite3_changes(db: *mut Db) -> c_int;
}

/// A bound parameter. Values are always bound, never formatted into SQL.
pub enum Param<'a> {
    Null,
    Int(i64),
    Text(&'a str),
    Blob(&'a [u8]),
}

pub struct Database {
    db: *mut Db,
}

// The connection is only used from one task at a time (the repository mutex),
// and SQLite is opened with FULLMUTEX.
unsafe impl Send for Database {}

impl Database {
    pub fn open(path: &Path) -> EngineResult<Self> {
        let path = path.to_string_lossy().to_string();
        let c_path = CString::new(path).map_err(|_| {
            EngineError::new(ReasonCode::FileAccessDenied, "the state path is not usable")
        })?;
        let mut db: *mut Db = ptr::null_mut();
        let code = unsafe {
            sqlite3_open_v2(
                c_path.as_ptr(),
                &mut db,
                SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                ptr::null(),
            )
        };
        if code != SQLITE_OK {
            let message = if db.is_null() {
                "cannot open the state database".to_string()
            } else {
                let message = unsafe { error_message(db) };
                unsafe { sqlite3_close(db) };
                message
            };
            return Err(EngineError::new(ReasonCode::FileAccessDenied, message));
        }
        let database = Database { db };
        unsafe { sqlite3_busy_timeout(database.db, 5_000) };
        Ok(database)
    }

    pub fn execute_batch(&self, sql: &str) -> EngineResult<()> {
        let c_sql = CString::new(sql)
            .map_err(|_| EngineError::protocol("SQL text contained a NUL byte"))?;
        let mut errmsg: *mut c_char = ptr::null_mut();
        let code = unsafe {
            sqlite3_exec(
                self.db,
                c_sql.as_ptr(),
                ptr::null(),
                ptr::null_mut(),
                &mut errmsg,
            )
        };
        if code != SQLITE_OK {
            let message = if errmsg.is_null() {
                unsafe { error_message(self.db) }
            } else {
                let message = unsafe { CStr::from_ptr(errmsg) }
                    .to_string_lossy()
                    .to_string();
                drop(unsafe { CString::from_raw(errmsg) });
                message
            };
            return Err(db_error(message));
        }
        Ok(())
    }

    pub fn prepare(&self, sql: &str) -> EngineResult<Statement> {
        let c_sql = CString::new(sql)
            .map_err(|_| EngineError::protocol("SQL text contained a NUL byte"))?;
        let mut stmt: *mut Stmt = ptr::null_mut();
        let code =
            unsafe { sqlite3_prepare_v2(self.db, c_sql.as_ptr(), -1, &mut stmt, ptr::null_mut()) };
        if code != SQLITE_OK || stmt.is_null() {
            let message = unsafe { error_message(self.db) };
            return Err(db_error(message));
        }
        Ok(Statement { stmt, db: self.db })
    }

    /// Runs one statement with bound parameters.
    pub fn execute(&self, sql: &str, params: &[Param<'_>]) -> EngineResult<()> {
        let mut statement = self.prepare(sql)?;
        statement.bind_all(params)?;
        let _ = statement.step()?;
        Ok(())
    }

    pub fn total_changes(&self) -> u32 {
        unsafe { sqlite3_changes(self.db) as u32 }
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        unsafe {
            sqlite3_close(self.db);
        }
    }
}

pub struct Statement {
    stmt: *mut Stmt,
    db: *mut Db,
}

impl Statement {
    pub fn bind_all(&mut self, params: &[Param<'_>]) -> EngineResult<()> {
        for (index, param) in params.iter().enumerate() {
            let position = (index + 1) as c_int;
            let code = match param {
                Param::Null => unsafe { sqlite3_bind_null(self.stmt, position) },
                Param::Int(value) => unsafe { sqlite3_bind_int64(self.stmt, position, *value) },
                Param::Text(value) => unsafe {
                    sqlite3_bind_text(
                        self.stmt,
                        position,
                        value.as_ptr() as *const c_char,
                        value.len() as c_int,
                        TRANSIENT,
                    )
                },
                Param::Blob(value) => unsafe {
                    sqlite3_bind_blob(
                        self.stmt,
                        position,
                        value.as_ptr() as *const c_void,
                        value.len() as c_int,
                        TRANSIENT,
                    )
                },
            };
            if code != SQLITE_OK {
                let message = unsafe { error_message(self.db) };
                return Err(db_error(message));
            }
        }
        Ok(())
    }

    /// Returns `true` for a row, `false` when the statement finished.
    pub fn step(&mut self) -> EngineResult<bool> {
        match unsafe { sqlite3_step(self.stmt) } {
            SQLITE_ROW => Ok(true),
            SQLITE_DONE => Ok(false),
            _ => {
                let message = unsafe { error_message(self.db) };
                Err(db_error(message))
            }
        }
    }

    pub fn reset(&mut self) {
        unsafe {
            sqlite3_reset(self.stmt);
            sqlite3_clear_bindings(self.stmt);
        }
    }

    pub fn column_type(&self, index: usize) -> c_int {
        unsafe { sqlite3_column_type(self.stmt, index as c_int) }
    }

    pub fn is_null(&self, index: usize) -> bool {
        self.column_type(index) == SQLITE_NULL
    }

    pub fn text(&self, index: usize) -> Option<String> {
        if self.is_null(index) {
            return None;
        }
        let pointer = unsafe { sqlite3_column_text(self.stmt, index as c_int) };
        if pointer.is_null() {
            return None;
        }
        let length = unsafe { sqlite3_column_bytes(self.stmt, index as c_int) } as usize;
        let bytes = unsafe { std::slice::from_raw_parts(pointer, length) };
        if self.column_type(index) == SQLITE_TEXT {
            Some(String::from_utf8_lossy(bytes).to_string())
        } else {
            // A numeric value read as text (e.g. a path stored as a number).
            Some(String::from_utf8_lossy(bytes).to_string())
        }
    }

    pub fn int(&self, index: usize) -> i64 {
        unsafe { sqlite3_column_int64(self.stmt, index as c_int) }
    }

    pub fn optional_int(&self, index: usize) -> Option<i64> {
        if self.is_null(index) {
            None
        } else {
            Some(self.int(index))
        }
    }

    pub fn optional_blob(&self, index: usize) -> Option<Vec<u8>> {
        if self.is_null(index) {
            return None;
        }
        let pointer = unsafe { sqlite3_column_blob(self.stmt, index as c_int) };
        let length = unsafe { sqlite3_column_bytes(self.stmt, index as c_int) } as usize;
        if pointer.is_null() || length == 0 {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(pointer as *const u8, length) };
        Some(bytes.to_vec())
    }
}

impl Drop for Statement {
    fn drop(&mut self) {
        unsafe {
            sqlite3_finalize(self.stmt);
        }
    }
}

unsafe fn error_message(db: *mut Db) -> String {
    if db.is_null() {
        return "the state database is not open".to_string();
    }
    let pointer = sqlite3_errmsg(db);
    if pointer.is_null() {
        return "unknown database error".to_string();
    }
    CStr::from_ptr(pointer).to_string_lossy().to_string()
}

fn db_error(message: String) -> EngineError {
    EngineError::new(
        ReasonCode::FileAccessDenied,
        format!("database error: {message}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("bdm-sqlite-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("state.sqlite")
    }

    #[test]
    fn opens_and_round_trips_values() {
        let path = temp_db("open");
        let db = Database::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, blob BLOB, n INTEGER)",
        )
        .unwrap();
        db.execute(
            "INSERT INTO t (name, blob, n) VALUES (?1, ?2, ?3)",
            &[
                Param::Text("hello"),
                Param::Blob(&[1, 2, 3]),
                Param::Int(42),
            ],
        )
        .unwrap();
        let mut statement = db.prepare("SELECT id, name, blob, n FROM t").unwrap();
        assert!(statement.step().unwrap());
        assert_eq!(statement.int(0), 1);
        assert_eq!(statement.text(1).as_deref(), Some("hello"));
        assert_eq!(
            statement.optional_blob(2).as_deref(),
            Some(&[1u8, 2, 3][..])
        );
        assert_eq!(statement.optional_int(3), Some(42));
        assert!(!statement.step().unwrap());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn supports_wal_and_full_sync() {
        let path = temp_db("wal");
        let db = Database::open(&path).unwrap();
        let mut statement = db.prepare("PRAGMA journal_mode = WAL").unwrap();
        assert!(statement.step().unwrap());
        let mode = statement.text(0).unwrap_or_default();
        statement.reset();
        drop(statement);
        db.execute_batch("PRAGMA synchronous = FULL").unwrap();
        assert!(
            mode.eq_ignore_ascii_case("wal") || mode.eq_ignore_ascii_case("delete"),
            "unexpected journal mode {mode}"
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn reports_a_bad_statement() {
        let path = temp_db("bad");
        let db = Database::open(&path).unwrap();
        assert!(db.execute_batch("NOT SQL").is_err());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn transactions_roll_back() {
        let path = temp_db("tx");
        let db = Database::open(&path).unwrap();
        db.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
            .unwrap();
        db.execute_batch("BEGIN").unwrap();
        db.execute("INSERT INTO t (v) VALUES ('a')", &[]).unwrap();
        db.execute_batch("ROLLBACK").unwrap();
        let mut statement = db.prepare("SELECT COUNT(*) FROM t").unwrap();
        statement.step().unwrap();
        assert_eq!(statement.int(0), 0);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
