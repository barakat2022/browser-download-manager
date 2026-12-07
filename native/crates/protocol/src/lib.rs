//! Native Messaging protocol shared by the native host and the browser extension.
//!
//! Wire format (both directions, see PRD 9.3):
//!
//! ```text
//!   +---------------------------+-------------------------+
//!   | u32 length, native-endian | `length` bytes of UTF-8 |
//!   +---------------------------+-------------------------+
//! ```
//!
//! The payload is a JSON envelope:
//!
//! ```json
//! { "protocol_version": 1, "request_id": 7, "type": "download.prepare", "payload": {} }
//! ```

pub mod frame;
pub mod messages;

pub use frame::{read_frame, write_frame, FrameError, MAX_FRAME_BYTES};
pub use messages::{
    parse_envelope, Envelope, MessageError, ReasonCode, PROTOCOL_VERSION, SOFT_MESSAGE_BYTES,
};

/// Message types defined by the PRD (section 9.3). Any other type is rejected.
pub const MESSAGE_TYPES: &[&str] = &[
    "hello",
    "engine_status",
    "download.prepare",
    "download.commit",
    "download.pause",
    "download.resume",
    "download.cancel",
    "download.retry",
    "download.list",
    "download.remove",
    "settings.get",
    "settings.update",
    "event.progress",
    "event.state",
    "error",
];

/// Returns true when `kind` is one of the protocol message types.
pub fn is_known_type(kind: &str) -> bool {
    MESSAGE_TYPES.contains(&kind)
}
