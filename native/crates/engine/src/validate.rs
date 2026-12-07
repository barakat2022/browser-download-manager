//! HTTP representation validation: `Content-Range` parsing, validator policy and
//! per-response checks for range workers (PRD 4.2, 4.3, ENG-010, ENG-012,
//! ENG-013, AUTH-independent).
//!
//! Nothing here trusts the server: a range response must prove that it is the
//! exact byte range of the exact representation we planned for.

use crate::error::{EngineError, EngineResult};
use crate::filename::filename_from_content_disposition;
use protocol::ReasonCode;

/// A parsed `Content-Range` header (`bytes start-end/total`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContentRange {
    pub start: u64,
    /// Inclusive.
    pub end: u64,
    /// `None` for `*`.
    pub total: Option<u64>,
}

impl ContentRange {
    pub fn len(&self) -> u64 {
        self.end - self.start + 1
    }

    pub fn is_empty(&self) -> bool {
        false
    }
}

/// Parses `bytes <start>-<end>/<total|*>`, rejecting anything else.
///
/// An unsatisfied range (`bytes */1234`) is not a range we can use, and a
/// malformed value must never be "repaired" into something plausible.
pub fn parse_content_range(value: &str) -> Result<ContentRange, EngineError> {
    let invalid = || {
        EngineError::new(
            ReasonCode::RangeResponseInvalid,
            "malformed Content-Range header",
        )
    };
    let value = value.trim();
    let (unit, rest) = value.split_once(' ').ok_or_else(invalid)?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return Err(invalid());
    }
    let (range, total) = rest.trim().split_once('/').ok_or_else(invalid)?;
    let (start, end) = range.split_once('-').ok_or_else(invalid)?;
    let start: u64 = start.trim().parse().map_err(|_| invalid())?;
    let end: u64 = end.trim().parse().map_err(|_| invalid())?;
    if start > end {
        return Err(invalid());
    }
    let total = match total.trim() {
        "*" => None,
        t => {
            let parsed: u64 = t.parse().map_err(|_| invalid())?;
            if end >= parsed {
                return Err(invalid());
            }
            Some(parsed)
        }
    };
    Ok(ContentRange { start, end, total })
}

/// Strict validator kinds we can use for `If-Range` and cross-session resume.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidatorKind {
    /// A strong ETag (`"abc"`), the preferred validator.
    StrongEtag,
    /// A usable Last-Modified date (strong: at least 60 s before `Date`).
    LastModified,
    /// A weak ETag (`W/"abc"`): never valid for `If-Range`.
    WeakEtag,
    /// No usable validator: no cross-session resume, no segmented transfer.
    None,
}

impl ValidatorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ValidatorKind::StrongEtag => "etag",
            ValidatorKind::LastModified => "last-modified",
            ValidatorKind::WeakEtag => "weak-etag",
            ValidatorKind::None => "none",
        }
    }
}

/// The selected validator for a representation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Validator {
    pub kind: ValidatorKind,
    /// Value for the `If-Range` header, if this validator can be used.
    pub if_range: Option<String>,
    /// Stored ETag (verbatim, including quotes).
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

impl Validator {
    pub fn usable(&self) -> bool {
        self.if_range.is_some()
    }
}

fn is_weak_etag(etag: &str) -> bool {
    let trimmed = etag.trim_start();
    trimmed.len() >= 2 && (trimmed.starts_with("W/") || trimmed.starts_with("w/"))
}

/// A Last-Modified date is only usable as a strong validator when it is at
/// least 60 seconds older than the response's `Date` (RFC 9110 §8.8.2.2). With
/// no `Date` header we cannot prove that, so the date is not used.
fn last_modified_is_strong(last_modified: &str, date: Option<&str>) -> bool {
    let Some(lm) = parse_http_date(last_modified) else {
        return false;
    };
    let Some(date) = date.and_then(parse_http_date) else {
        return false;
    };
    date.saturating_sub(lm) >= 60
}

/// Chooses the validator for `If-Range`, preferring a strong ETag.
pub fn classify_validator(
    etag: Option<&str>,
    last_modified: Option<&str>,
    date: Option<&str>,
) -> Validator {
    let etag_value = etag.map(str::trim).filter(|e| !e.is_empty());
    let lm_value = last_modified.map(str::trim).filter(|e| !e.is_empty());

    let strong_etag = etag_value.filter(|e| !is_weak_etag(e));
    if let Some(etag) = strong_etag {
        return Validator {
            kind: ValidatorKind::StrongEtag,
            if_range: Some(etag.to_string()),
            etag: Some(etag.to_string()),
            last_modified: lm_value.map(str::to_string),
        };
    }

    if let Some(lm) = lm_value {
        if last_modified_is_strong(lm, date) {
            return Validator {
                kind: ValidatorKind::LastModified,
                if_range: Some(lm.to_string()),
                etag: etag_value.map(str::to_string),
                last_modified: Some(lm.to_string()),
            };
        }
    }

    let kind = if etag_value.is_some() {
        ValidatorKind::WeakEtag
    } else {
        ValidatorKind::None
    };
    Validator {
        kind,
        if_range: None,
        etag: etag_value.map(str::to_string),
        last_modified: lm_value.map(str::to_string),
    }
}

/// What a preflight (`Range: bytes=0-0`) response told us.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeFacts {
    pub total_bytes: Option<u64>,
    /// `true` only after a correct `206` with a matching `Content-Range`.
    pub range_supported: bool,
    pub validator: Validator,
    pub mime_type: Option<String>,
    pub filename: Option<String>,
}

/// Headers needed to interpret a preflight (`Range: bytes=0-0`) response.
#[derive(Default)]
pub struct ProbeResponse<'a> {
    pub status: u16,
    pub content_range: Option<&'a str>,
    pub content_length: Option<u64>,
    pub content_type: Option<&'a str>,
    pub content_disposition: Option<&'a str>,
    pub etag: Option<&'a str>,
    pub last_modified: Option<&'a str>,
    pub date: Option<&'a str>,
}

/// Validates the preflight response. A `200 OK` means the server ignored the
/// range request, which rules out segmented transfer (PRD 4.2).
pub fn check_probe_response(response: ProbeResponse<'_>) -> ProbeFacts {
    let validator = classify_validator(response.etag, response.last_modified, response.date);
    let mut facts = ProbeFacts {
        total_bytes: None,
        range_supported: false,
        validator,
        mime_type: response
            .content_type
            .and_then(|c| c.split(';').next())
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty()),
        filename: None,
    };

    if response.status == 206 {
        if let Some(cr) = response
            .content_range
            .and_then(|v| parse_content_range(v).ok())
        {
            if cr.start == 0 && cr.end == 0 {
                facts.total_bytes = cr.total;
                facts.range_supported = true;
            }
        }
    } else if response.status == 200 {
        facts.total_bytes = response.content_length;
    }
    // The server's own name is a suggestion only: the caller sanitizes it and
    // keeps the file inside the download directory.
    facts.filename = response
        .content_disposition
        .and_then(filename_from_content_disposition);
    facts
}

/// A planned segment that a worker must fetch.
#[derive(Debug, Clone)]
pub struct ExpectedRange {
    pub start: u64,
    pub end: u64,
    /// Total representation length from the probe.
    pub total: u64,
}

/// What a validated range response must satisfy before any byte is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RangeResponse {
    /// Number of payload bytes the response must deliver.
    pub expected_bytes: u64,
}

/// Validates a worker response (PRD ENG-010/ENG-013).
///
/// Rejects a `200 OK` (range ignored), a mismatched `Content-Range`, a
/// different total length, a wrong `Content-Length`, and an inverted range.
/// The caller must abort the job instead of appending the response.
pub fn check_range_response(
    status: u16,
    content_range: Option<&str>,
    content_length: Option<u64>,
    expected: &ExpectedRange,
) -> EngineResult<RangeResponse> {
    if status == 200 {
        return Err(EngineError::new(
            ReasonCode::RangeUnsupported,
            "server ignored the Range request",
        ));
    }
    if status != 206 {
        return Err(EngineError::new(
            ReasonCode::HttpStatus,
            format!("unexpected status {status} for a range request"),
        ));
    }
    let Some(raw) = content_range else {
        return Err(EngineError::new(
            ReasonCode::RangeResponseInvalid,
            "206 response without a Content-Range header",
        ));
    };
    let parsed = parse_content_range(raw)?;
    if parsed.start != expected.start || parsed.end != expected.end {
        return Err(EngineError::new(
            ReasonCode::RangeResponseInvalid,
            "Content-Range does not match the planned segment",
        ));
    }
    match parsed.total {
        Some(total) if total == expected.total => {}
        Some(_) => {
            return Err(EngineError::new(
                ReasonCode::ResourceChanged,
                "response total length changed",
            ))
        }
        None => {
            return Err(EngineError::new(
                ReasonCode::RangeResponseInvalid,
                "Content-Range is missing the complete length",
            ))
        }
    }
    let expected_bytes = expected.end - expected.start + 1;
    if let Some(length) = content_length {
        if length != expected_bytes {
            return Err(EngineError::new(
                ReasonCode::RangeResponseInvalid,
                "Content-Length does not match the segment length",
            ));
        }
    }
    Ok(RangeResponse { expected_bytes })
}

/// Validates a single-stream response, used when the server ignored `Range`.
///
/// There is no `Content-Range` to check and no offset to resume from, so the
/// only guarantees available are the status and, when present, the length.
pub fn check_stream_response(
    status: u16,
    content_length: Option<u64>,
    expected_bytes: u64,
) -> EngineResult<()> {
    if status != 200 {
        return Err(EngineError::new(
            ReasonCode::HttpStatus,
            format!("unexpected status {status} for a single-stream download"),
        ));
    }
    if let Some(length) = content_length {
        if length != expected_bytes {
            return Err(EngineError::new(
                ReasonCode::ResourceChanged,
                "Content-Length does not match the size from the preflight",
            ));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// HTTP-date parsing (IMF-fixdate only, which is what servers must send)
// ---------------------------------------------------------------------------

/// Parses an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`) into seconds since
/// the Unix epoch. Returns `None` for anything else; no guessing.
pub fn parse_http_date(value: &str) -> Option<u64> {
    let value = value.trim();
    let (weekday, rest) = value.split_once(", ")?;
    if weekday.len() != 3 {
        return None;
    }
    let mut parts = rest.split(' ');
    let day: u64 = parts.next()?.parse().ok()?;
    let month = match parts.next()? {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts.next()?.parse().ok()?;
    let time = parts.next()?;
    if parts.next()? != "GMT" || parts.next().is_some() {
        return None;
    }
    if !(1..=31).contains(&day) {
        return None;
    }
    let mut clock = time.split(':');
    let hour: i64 = clock.next()?.parse().ok()?;
    let minute: i64 = clock.next()?.parse().ok()?;
    let second: i64 = clock.next()?.parse().ok()?;
    if clock.next().is_some() || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let days = days_from_civil(year, month, day as i64)?;
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second;
    if seconds < 0 {
        return None;
    }
    Some(seconds as u64)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's
/// `days_from_civil`). Returns `None` for impossible dates such as 31 Feb.
fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    let leap = |y: i64| (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let month_days = [
        31,
        if leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let limit = month_days.get((month - 1) as usize)?;
    if day < 1 || day > *limit {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err_code<T>(result: EngineResult<T>) -> ReasonCode {
        match result {
            Ok(_) => panic!("expected an error"),
            Err(e) => e.code,
        }
    }

    #[test]
    fn parses_a_complete_content_range() {
        let cr = parse_content_range("bytes 0-0/12345").unwrap();
        assert_eq!(
            cr,
            ContentRange {
                start: 0,
                end: 0,
                total: Some(12345)
            }
        );
        assert_eq!(cr.len(), 1);
    }

    #[test]
    fn parses_an_unknown_total() {
        let cr = parse_content_range("bytes 100-199/*").unwrap();
        assert_eq!(cr.total, None);
        assert_eq!(cr.len(), 100);
    }

    #[test]
    fn rejects_malformed_content_ranges() {
        for value in [
            "",
            "bytes",
            "bytes 0-0",
            "items 0-0/10",
            "bytes 5-4/10",
            "bytes 0-10/10",
            "bytes */10",
            "bytes a-b/c",
            "-1-2/3",
        ] {
            let normalized = value.trim();
            match parse_content_range(normalized) {
                Ok(parsed) => panic!("accepted {value:?} as {parsed:?}"),
                Err(e) => assert_eq!(e.code, ReasonCode::RangeResponseInvalid),
            }
        }
    }

    #[test]
    fn tolerates_case_and_padding() {
        let cr = parse_content_range("  BYTES  10-19 / 100 ").unwrap();
        assert_eq!(
            cr,
            ContentRange {
                start: 10,
                end: 19,
                total: Some(100)
            }
        );
    }

    #[test]
    fn strong_etag_is_preferred_for_if_range() {
        let v = classify_validator(
            Some("\"abc123\""),
            Some("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some("Sun, 06 Nov 1994 09:00:00 GMT"),
        );
        assert_eq!(v.kind, ValidatorKind::StrongEtag);
        assert_eq!(v.if_range.as_deref(), Some("\"abc123\""));
        assert!(v.usable());
    }

    #[test]
    fn weak_etag_is_never_used_for_if_range() {
        let v = classify_validator(Some("W/\"abc\""), None, None);
        assert_eq!(v.kind, ValidatorKind::WeakEtag);
        assert_eq!(v.if_range, None);
        assert!(!v.usable());
    }

    #[test]
    fn weak_etag_falls_back_to_a_strong_last_modified() {
        let v = classify_validator(
            Some("w/\"abc\""),
            Some("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some("Sun, 06 Nov 1994 09:00:00 GMT"),
        );
        assert_eq!(v.kind, ValidatorKind::LastModified);
        assert_eq!(v.if_range.as_deref(), Some("Sun, 06 Nov 1994 08:49:37 GMT"));
    }

    #[test]
    fn recent_last_modified_is_not_a_strong_validator() {
        let v = classify_validator(
            None,
            Some("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some("Sun, 06 Nov 1994 08:49:40 GMT"),
        );
        assert_eq!(v.kind, ValidatorKind::None);
        assert_eq!(v.if_range, None);
    }

    #[test]
    fn last_modified_without_date_is_not_used() {
        let v = classify_validator(None, Some("Sun, 06 Nov 1994 08:49:37 GMT"), None);
        assert_eq!(v.kind, ValidatorKind::None);
    }

    #[test]
    fn no_validator_means_no_resume() {
        let v = classify_validator(None, None, None);
        assert_eq!(v.kind, ValidatorKind::None);
        assert!(!v.usable());
    }

    #[test]
    fn probe_confirms_range_support_only_on_206() {
        let facts = check_probe_response(ProbeResponse {
            status: 206,
            content_range: Some("bytes 0-0/4096"),
            content_length: Some(1),
            content_type: Some("application/zip"),
            etag: Some("\"v1\""),
            ..ProbeResponse::default()
        });
        assert!(facts.range_supported);
        assert_eq!(facts.total_bytes, Some(4096));
        assert_eq!(facts.mime_type.as_deref(), Some("application/zip"));
        assert_eq!(facts.validator.kind, ValidatorKind::StrongEtag);

        let ignored = check_probe_response(ProbeResponse {
            status: 200,
            content_length: Some(4096),
            ..ProbeResponse::default()
        });
        assert!(!ignored.range_supported);
        assert_eq!(ignored.total_bytes, Some(4096));

        let wrong_range = check_probe_response(ProbeResponse {
            status: 206,
            content_range: Some("bytes 0-5/4096"),
            content_length: Some(6),
            ..ProbeResponse::default()
        });
        assert!(!wrong_range.range_supported);

        let malformed = check_probe_response(ProbeResponse {
            status: 206,
            content_range: Some("bytes 0-0/abc"),
            content_length: Some(1),
            ..ProbeResponse::default()
        });
        assert!(!malformed.range_supported);
    }

    #[test]
    fn accepts_a_correct_range_response() {
        let expected = ExpectedRange {
            start: 100,
            end: 199,
            total: 1000,
        };
        let r =
            check_range_response(206, Some("bytes 100-199/1000"), Some(100), &expected).unwrap();
        assert_eq!(r.expected_bytes, 100);
    }

    #[test]
    fn rejects_a_200_that_ignored_the_range() {
        let expected = ExpectedRange {
            start: 0,
            end: 99,
            total: 1000,
        };
        assert_eq!(
            err_code(check_range_response(200, None, Some(1000), &expected)),
            ReasonCode::RangeUnsupported
        );
    }

    #[test]
    fn rejects_a_mismatched_content_range() {
        let expected = ExpectedRange {
            start: 100,
            end: 199,
            total: 1000,
        };
        for header in [
            "bytes 0-99/1000",
            "bytes 200-299/1000",
            "bytes 100-198/1000",
        ] {
            assert_eq!(
                err_code(check_range_response(206, Some(header), None, &expected)),
                ReasonCode::RangeResponseInvalid,
                "{header}"
            );
        }
    }

    #[test]
    fn rejects_a_changed_total_length() {
        let expected = ExpectedRange {
            start: 0,
            end: 99,
            total: 1000,
        };
        assert_eq!(
            err_code(check_range_response(
                206,
                Some("bytes 0-99/2000"),
                None,
                &expected
            )),
            ReasonCode::ResourceChanged
        );
    }

    #[test]
    fn rejects_a_missing_total_length() {
        let expected = ExpectedRange {
            start: 0,
            end: 99,
            total: 1000,
        };
        assert_eq!(
            err_code(check_range_response(
                206,
                Some("bytes 0-99/*"),
                None,
                &expected
            )),
            ReasonCode::RangeResponseInvalid
        );
    }

    #[test]
    fn rejects_a_wrong_content_length() {
        let expected = ExpectedRange {
            start: 0,
            end: 99,
            total: 1000,
        };
        assert_eq!(
            err_code(check_range_response(
                206,
                Some("bytes 0-99/1000"),
                Some(50),
                &expected
            )),
            ReasonCode::RangeResponseInvalid
        );
    }

    #[test]
    fn rejects_other_statuses() {
        let expected = ExpectedRange {
            start: 0,
            end: 99,
            total: 1000,
        };
        for status in [403, 404, 416, 429, 500, 503] {
            assert_eq!(
                err_code(check_range_response(status, None, None, &expected)),
                ReasonCode::HttpStatus
            );
        }
    }

    #[test]
    fn parses_imf_fixdate() {
        assert_eq!(
            parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
    }

    #[test]
    fn rejects_bad_dates() {
        for value in [
            "",
            "06 Nov 1994 08:49:37 GMT",
            "Sun, 31 Feb 1994 08:49:37 GMT",
            "Sun, 06 Foo 1994 08:49:37 GMT",
            "Sun, 06 Nov 1994 24:00:00 GMT",
            "Sun, 06 Nov 1994 08:49:37 UTC",
        ] {
            assert_eq!(parse_http_date(value), None, "{value}");
        }
    }
}

#[cfg(test)]
mod stream_response_tests {
    use super::*;

    #[test]
    fn accepts_a_plain_200_with_the_expected_length() {
        assert!(check_stream_response(200, Some(2048), 2048).is_ok());
        // A server may omit Content-Length for a stream.
        assert!(check_stream_response(200, None, 2048).is_ok());
    }

    #[test]
    fn rejects_a_stream_that_is_not_a_200() {
        let error = check_stream_response(206, Some(1), 2048).unwrap_err();
        assert_eq!(error.code, ReasonCode::HttpStatus);
    }

    #[test]
    fn rejects_a_length_that_changed_since_the_probe() {
        let error = check_stream_response(200, Some(4096), 2048).unwrap_err();
        assert_eq!(error.code, ReasonCode::ResourceChanged);
    }
}
