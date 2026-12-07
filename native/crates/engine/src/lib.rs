//! Download engine: probing, range planning, validated transfer, durable state.
//!
//! The engine never trusts the browser, the network or a filename. Every byte
//! that reaches the filesystem is validated against a planned segment, and
//! every checkpoint is committed only after the data was written and synced.

pub mod config;
pub mod crypto;
pub mod engine;
pub mod error;
pub mod filename;
pub mod http;
pub mod repo;
pub mod retry;
pub mod segments;
pub mod sqlite;
pub mod transfer;
pub mod url_policy;
pub mod validate;

pub use config::{SanitizedSettings, Settings};
pub use engine::{CookieGrant, Engine, PrepareRequest, ENGINE_VERSION};
pub use error::{EngineError, EngineResult};
pub use filename::{sanitize_filename, CollisionPolicy};
pub use repo::{InsertOutcome, Job, JobState, Repository, SegmentRow};
pub use segments::{partition, Segment};
pub use transfer::{Control, Plan, Progress};
pub use url_policy::{AddressScope, UrlMode};
pub use validate::{ExpectedRange, Validator, ValidatorKind};
