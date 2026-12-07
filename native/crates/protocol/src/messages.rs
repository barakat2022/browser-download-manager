//! Versioned JSON envelope validation.

use crate::is_known_type;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

/// Only version 1 is implemented. A peer that announces another version is told
/// so explicitly instead of being ignored (PRD 14.2: unsupported protocol version).
pub const PROTOCOL_VERSION: u32 = 1;

/// Conservative internal target for host-to-browser messages (PRD 9.3).
pub const SOFT_MESSAGE_BYTES: usize = 256 * 1024;

/// Structured reason codes (PRD 13). Only these strings may appear in
/// diagnostics, so the UI can localize them and no free-form text leaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReasonCode {
    #[serde(rename = "CAPTURE_NO_PERMISSION")]
    CaptureNoPermission,
    #[serde(rename = "CAPTURE_METHOD_UNKNOWN")]
    CaptureMethodUnknown,
    #[serde(rename = "CAPTURE_AMBIGUOUS_REQUEST_MATCH")]
    CaptureAmbiguousRequestMatch,
    #[serde(rename = "CAPTURE_INCOGNITO_SKIPPED")]
    CaptureIncognitoSkipped,
    #[serde(rename = "CAPTURE_DANGER_SKIPPED")]
    CaptureDangerSkipped,
    #[serde(rename = "ENGINE_NOT_CONNECTED")]
    EngineNotConnected,
    #[serde(rename = "RANGE_UNSUPPORTED")]
    RangeUnsupported,
    #[serde(rename = "RANGE_RESPONSE_INVALID")]
    RangeResponseInvalid,
    #[serde(rename = "VALIDATOR_MISSING")]
    ValidatorMissing,
    #[serde(rename = "RESOURCE_CHANGED")]
    ResourceChanged,
    #[serde(rename = "AUTH_REQUIRED")]
    AuthRequired,
    #[serde(rename = "AUTH_NOT_GRANTED")]
    AuthNotGranted,
    #[serde(rename = "REDIRECT_CROSS_ORIGIN")]
    RedirectCrossOrigin,
    #[serde(rename = "SSRF_BLOCKED")]
    SsrfBlocked,
    #[serde(rename = "SERVER_RATE_LIMITED")]
    ServerRateLimited,
    #[serde(rename = "NETWORK_OFFLINE")]
    NetworkOffline,
    #[serde(rename = "DISK_FULL")]
    DiskFull,
    #[serde(rename = "FILE_ACCESS_DENIED")]
    FileAccessDenied,
    #[serde(rename = "HANDOFF_ROLLBACK")]
    HandoffRollback,
    /// A URL that is not an acceptable HTTP(S) GET target.
    #[serde(rename = "URL_REJECTED")]
    UrlRejected,
    /// The destination path was rejected by the path safety checks.
    #[serde(rename = "PATH_REJECTED")]
    PathRejected,
    /// The server answered with an unexpected HTTP status.
    #[serde(rename = "HTTP_STATUS")]
    HttpStatus,
    /// A message did not match the protocol schema.
    #[serde(rename = "PROTOCOL_INVALID")]
    ProtocolInvalid,
}

impl ReasonCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ReasonCode::CaptureNoPermission => "CAPTURE_NO_PERMISSION",
            ReasonCode::CaptureMethodUnknown => "CAPTURE_METHOD_UNKNOWN",
            ReasonCode::CaptureAmbiguousRequestMatch => "CAPTURE_AMBIGUOUS_REQUEST_MATCH",
            ReasonCode::CaptureIncognitoSkipped => "CAPTURE_INCOGNITO_SKIPPED",
            ReasonCode::CaptureDangerSkipped => "CAPTURE_DANGER_SKIPPED",
            ReasonCode::EngineNotConnected => "ENGINE_NOT_CONNECTED",
            ReasonCode::RangeUnsupported => "RANGE_UNSUPPORTED",
            ReasonCode::RangeResponseInvalid => "RANGE_RESPONSE_INVALID",
            ReasonCode::ValidatorMissing => "VALIDATOR_MISSING",
            ReasonCode::ResourceChanged => "RESOURCE_CHANGED",
            ReasonCode::AuthRequired => "AUTH_REQUIRED",
            ReasonCode::AuthNotGranted => "AUTH_NOT_GRANTED",
            ReasonCode::RedirectCrossOrigin => "REDIRECT_CROSS_ORIGIN",
            ReasonCode::SsrfBlocked => "SSRF_BLOCKED",
            ReasonCode::ServerRateLimited => "SERVER_RATE_LIMITED",
            ReasonCode::NetworkOffline => "NETWORK_OFFLINE",
            ReasonCode::DiskFull => "DISK_FULL",
            ReasonCode::FileAccessDenied => "FILE_ACCESS_DENIED",
            ReasonCode::HandoffRollback => "HANDOFF_ROLLBACK",
            ReasonCode::UrlRejected => "URL_REJECTED",
            ReasonCode::PathRejected => "PATH_REJECTED",
            ReasonCode::HttpStatus => "HTTP_STATUS",
            ReasonCode::ProtocolInvalid => "PROTOCOL_INVALID",
        }
    }
}

impl fmt::Display for ReasonCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A protocol message. `kind` maps to the JSON field `type`, which is a
/// reserved word in Rust but the name the protocol uses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Envelope {
    pub protocol_version: u32,
    pub request_id: u64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub payload: Value,
}

impl Envelope {
    pub fn new(kind: impl Into<String>, request_id: u64, payload: Value) -> Self {
        Envelope {
            protocol_version: PROTOCOL_VERSION,
            request_id,
            kind: kind.into(),
            payload,
        }
    }

    /// A successful reply to `request_id`.
    pub fn ok(request_id: u64, kind: impl Into<String>, payload: Value) -> Self {
        Envelope::new(kind, request_id, payload)
    }

    /// A structured error reply. `code` is one of the PRD reason codes and
    /// `message` must never contain URLs, query strings or credentials.
    pub fn error(request_id: u64, code: ReasonCode) -> Self {
        Envelope::new(
            "error",
            request_id,
            serde_json::json!({ "code": code.as_str(), "message": code.as_str() }),
        )
    }

    pub fn to_json(&self) -> Result<String, MessageError> {
        serde_json::to_string(self).map_err(|e| MessageError::Serialization(e.to_string()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MessageError {
    MalformedJson(String),
    UnsupportedVersion { found: u32, expected: u32 },
    UnknownType(String),
    TooLarge { len: usize, limit: usize },
    Serialization(String),
}

impl fmt::Display for MessageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MessageError::MalformedJson(m) => write!(f, "malformed JSON message: {m}"),
            MessageError::UnsupportedVersion { found, expected } => {
                write!(
                    f,
                    "unsupported protocol version {found} (expected {expected})"
                )
            }
            MessageError::UnknownType(t) => write!(f, "unknown message type {t:?}"),
            MessageError::TooLarge { len, limit } => {
                write!(f, "message of {len} bytes exceeds limit of {limit} bytes")
            }
            MessageError::Serialization(message) => {
                write!(f, "message could not be serialized: {message}")
            }
        }
    }
}

impl std::error::Error for MessageError {}

/// Parses and validates a JSON envelope: size, syntax, protocol version and
/// message type are all checked before the payload is trusted.
pub fn parse_envelope(text: &str, limit: usize) -> Result<Envelope, MessageError> {
    if text.len() > limit {
        return Err(MessageError::TooLarge {
            len: text.len(),
            limit,
        });
    }
    let envelope: Envelope =
        serde_json::from_str(text).map_err(|e| MessageError::MalformedJson(e.to_string()))?;
    if envelope.protocol_version != PROTOCOL_VERSION {
        return Err(MessageError::UnsupportedVersion {
            found: envelope.protocol_version,
            expected: PROTOCOL_VERSION,
        });
    }
    if !is_known_type(&envelope.kind) {
        return Err(MessageError::UnknownType(envelope.kind));
    }
    Ok(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_valid_envelope() {
        let text = r#"{"protocol_version":1,"request_id":9,"type":"hello","payload":{"ext_version":"0.1.0"}}"#;
        let env = parse_envelope(text, SOFT_MESSAGE_BYTES).unwrap();
        assert_eq!(env.request_id, 9);
        assert_eq!(env.kind, "hello");
        assert_eq!(env.payload["ext_version"], "0.1.0");
    }

    #[test]
    fn rejects_malformed_json() {
        assert!(matches!(
            parse_envelope("{not json", SOFT_MESSAGE_BYTES),
            Err(MessageError::MalformedJson(_))
        ));
    }

    #[test]
    fn rejects_an_unsupported_protocol_version() {
        let text = r#"{"protocol_version":2,"request_id":1,"type":"hello","payload":{}}"#;
        assert_eq!(
            parse_envelope(text, SOFT_MESSAGE_BYTES),
            Err(MessageError::UnsupportedVersion {
                found: 2,
                expected: 1
            })
        );
    }

    #[test]
    fn rejects_an_unknown_message_type() {
        let text = r#"{"protocol_version":1,"request_id":1,"type":"download.evil","payload":{}}"#;
        assert_eq!(
            parse_envelope(text, SOFT_MESSAGE_BYTES),
            Err(MessageError::UnknownType("download.evil".into()))
        );
    }

    #[test]
    fn rejects_an_oversized_message_before_parsing() {
        let text = "x".repeat(64);
        assert!(matches!(
            parse_envelope(&text, 32),
            Err(MessageError::TooLarge { .. })
        ));
    }

    #[test]
    fn error_envelopes_use_structured_codes() {
        let env = Envelope::error(3, ReasonCode::SsrfBlocked);
        assert_eq!(env.kind, "error");
        let json: Value = serde_json::from_str(&env.to_json().unwrap()).unwrap();
        assert_eq!(json["payload"]["code"], "SSRF_BLOCKED");
    }

    #[test]
    fn every_reason_code_round_trips_through_json() {
        for code in [
            ReasonCode::CaptureNoPermission,
            ReasonCode::CaptureMethodUnknown,
            ReasonCode::CaptureAmbiguousRequestMatch,
            ReasonCode::CaptureIncognitoSkipped,
            ReasonCode::CaptureDangerSkipped,
            ReasonCode::EngineNotConnected,
            ReasonCode::RangeUnsupported,
            ReasonCode::RangeResponseInvalid,
            ReasonCode::ValidatorMissing,
            ReasonCode::ResourceChanged,
            ReasonCode::AuthRequired,
            ReasonCode::AuthNotGranted,
            ReasonCode::RedirectCrossOrigin,
            ReasonCode::SsrfBlocked,
            ReasonCode::ServerRateLimited,
            ReasonCode::NetworkOffline,
            ReasonCode::DiskFull,
            ReasonCode::FileAccessDenied,
            ReasonCode::HandoffRollback,
            ReasonCode::UrlRejected,
            ReasonCode::PathRejected,
            ReasonCode::HttpStatus,
            ReasonCode::ProtocolInvalid,
        ] {
            let encoded = serde_json::to_string(&code).unwrap();
            assert_eq!(encoded, format!("\"{}\"", code.as_str()));
            let decoded: ReasonCode = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, code);
        }
    }
}
