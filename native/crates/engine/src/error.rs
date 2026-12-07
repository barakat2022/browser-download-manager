//! Structured engine errors.
//!
//! Every failure carries a PRD reason code so the extension can explain a
//! fallback, and a `detail` string that must already be safe to show and to
//! log: no URLs with query strings, no cookies, no headers.

use protocol::ReasonCode;
use std::fmt;

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: ReasonCode,
    pub detail: String,
}

impl EngineError {
    pub fn new(code: ReasonCode, detail: impl Into<String>) -> Self {
        EngineError {
            code,
            detail: detail.into(),
        }
    }

    pub fn url_rejected(detail: impl Into<String>) -> Self {
        EngineError::new(ReasonCode::UrlRejected, detail)
    }

    pub fn path_rejected(detail: impl Into<String>) -> Self {
        EngineError::new(ReasonCode::PathRejected, detail)
    }

    pub fn protocol(detail: impl Into<String>) -> Self {
        EngineError::new(ReasonCode::ProtocolInvalid, detail)
    }
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.detail)
    }
}

impl std::error::Error for EngineError {}

pub type EngineResult<T> = Result<T, EngineError>;
