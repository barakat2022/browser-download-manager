//! Length-prefixed framing for Native Messaging.
//!
//! The length prefix is a native-endian `u32` per the Native Messaging
//! specification (little-endian on every supported Windows target).
//!
//! All reads are bounded: a frame larger than the caller's limit is rejected
//! *before* allocating, so a hostile or broken peer cannot make the host
//! allocate an arbitrary amount of memory.

use std::fmt;
use std::io::{self, Read, Write};

/// Absolute upper bound accepted by this implementation (PRD 9.3: host-to-browser
/// messages stay below 1 MiB).
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

#[derive(Debug)]
pub enum FrameError {
    /// Underlying I/O failure (including a truncated frame).
    Io(io::Error),
    /// The declared frame length exceeded the caller's limit.
    TooLarge { declared: u64, limit: usize },
    /// The payload was not valid UTF-8.
    NotUtf8,
    /// The caller tried to write a frame above the limit.
    FrameLimitExceeded { len: usize, limit: usize },
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FrameError::Io(e) => write!(f, "io error: {e}"),
            FrameError::TooLarge { declared, limit } => {
                write!(
                    f,
                    "frame of {declared} bytes exceeds limit of {limit} bytes"
                )
            }
            FrameError::NotUtf8 => write!(f, "frame payload is not valid UTF-8"),
            FrameError::FrameLimitExceeded { len, limit } => {
                write!(f, "refusing to write {len}-byte frame, limit is {limit}")
            }
        }
    }
}

impl std::error::Error for FrameError {}

impl From<io::Error> for FrameError {
    fn from(e: io::Error) -> Self {
        FrameError::Io(e)
    }
}

/// Reads one frame, returning `Ok(None)` on a clean end of stream.
///
/// A partial length prefix or a truncated payload is an error, never a silent
/// short read: a half-delivered message must not be parsed.
pub fn read_frame<R: Read>(reader: &mut R, limit: usize) -> Result<Option<String>, FrameError> {
    let limit = limit.min(MAX_FRAME_BYTES);
    let mut header = [0u8; 4];
    let mut read = 0usize;
    while read < header.len() {
        match reader.read(&mut header[read..]) {
            Ok(0) if read == 0 => return Ok(None),
            Ok(0) => {
                return Err(FrameError::Io(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "stream ended inside a length prefix",
                )))
            }
            Ok(n) => read += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FrameError::Io(e)),
        }
    }

    let declared = u32::from_ne_bytes(header) as u64;
    if declared > limit as u64 {
        return Err(FrameError::TooLarge { declared, limit });
    }
    let mut buf = vec![0u8; declared as usize];
    let mut filled = 0usize;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => {
                return Err(FrameError::Io(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "stream ended inside a frame payload",
                )))
            }
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(FrameError::Io(e)),
        }
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| FrameError::NotUtf8)
}

/// Writes one frame and flushes it, so a message is never left buffered while
/// the peer waits for it.
pub fn write_frame<W: Write>(
    writer: &mut W,
    payload: &str,
    limit: usize,
) -> Result<(), FrameError> {
    let limit = limit.min(MAX_FRAME_BYTES);
    let bytes = payload.as_bytes();
    if bytes.len() > limit {
        return Err(FrameError::FrameLimitExceeded {
            len: bytes.len(),
            limit,
        });
    }
    writer.write_all(&(bytes.len() as u32).to_ne_bytes())?;
    writer.write_all(bytes)?;
    writer.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn framed(payload: &str) -> Vec<u8> {
        let mut out = Vec::new();
        write_frame(&mut out, payload, MAX_FRAME_BYTES).unwrap();
        out
    }

    #[test]
    fn round_trips_a_payload() {
        let bytes = framed(r#"{"type":"hello"}"#);
        let mut cursor = io::Cursor::new(bytes);
        let got = read_frame(&mut cursor, MAX_FRAME_BYTES).unwrap();
        assert_eq!(got.as_deref(), Some(r#"{"type":"hello"}"#));
    }

    #[test]
    fn uses_a_native_endian_u32_prefix() {
        let bytes = framed("abc");
        assert_eq!(&bytes[..4], &3u32.to_ne_bytes());
        assert_eq!(&bytes[4..], b"abc");
    }

    #[test]
    fn clean_eof_returns_none() {
        let mut cursor = io::Cursor::new(Vec::new());
        assert!(read_frame(&mut cursor, MAX_FRAME_BYTES).unwrap().is_none());
    }

    #[test]
    fn truncation_inside_prefix_is_an_error() {
        let mut cursor = io::Cursor::new(vec![1u8, 0]);
        assert!(matches!(
            read_frame(&mut cursor, MAX_FRAME_BYTES),
            Err(FrameError::Io(_))
        ));
    }

    #[test]
    fn truncation_inside_payload_is_an_error() {
        let mut bytes = framed("hello world");
        bytes.truncate(8);
        let mut cursor = io::Cursor::new(bytes);
        assert!(matches!(
            read_frame(&mut cursor, MAX_FRAME_BYTES),
            Err(FrameError::Io(_))
        ));
    }

    #[test]
    fn rejects_an_huge_declared_length_without_allocating() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&(u32::MAX).to_ne_bytes());
        bytes.extend_from_slice(b"{}");
        let mut cursor = io::Cursor::new(bytes);
        match read_frame(&mut cursor, 4096) {
            Err(FrameError::TooLarge { declared, limit }) => {
                assert_eq!(declared, u32::MAX as u64);
                assert_eq!(limit, 4096);
            }
            other => panic!("expected TooLarge, got {other:?}"),
        }
    }

    #[test]
    fn rejects_invalid_utf8() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&2u32.to_ne_bytes());
        bytes.extend_from_slice(&[0xff, 0xfe]);
        let mut cursor = io::Cursor::new(bytes);
        assert!(matches!(
            read_frame(&mut cursor, MAX_FRAME_BYTES),
            Err(FrameError::NotUtf8)
        ));
    }

    #[test]
    fn refuses_to_write_an_oversized_frame() {
        let big = "x".repeat(64);
        let mut out = Vec::new();
        assert!(matches!(
            write_frame(&mut out, &big, 32),
            Err(FrameError::FrameLimitExceeded { .. })
        ));
        assert!(
            out.is_empty(),
            "nothing may be written for a rejected frame"
        );
    }
}
