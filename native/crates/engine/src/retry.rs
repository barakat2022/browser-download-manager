//! Bounded retry policy with jitter and `Retry-After` support (PRD ENG-018/019).

use crate::validate::parse_http_date;
use std::time::Duration;

/// First retry delay; doubles with each attempt.
pub const BASE_DELAY: Duration = Duration::from_millis(500);
/// Never wait longer than this between attempts for our own backoff.
pub const MAX_DELAY: Duration = Duration::from_secs(30);
/// A server that asks us to wait longer than this is not retried in-process:
/// the job is parked in a waiting state instead of holding a worker for hours.
pub const MAX_RETRY_AFTER: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusClass {
    /// The request succeeded (2xx, or 206 for range requests).
    Success,
    /// Retryable, and the server may have sent `Retry-After` (429, 503).
    RetryAfter,
    /// Retryable with our own backoff (408, 5xx except 501/505).
    Transient,
    /// Not retryable: authentication, missing resource, invalid range, policy.
    Fatal,
}

pub fn classify_status(status: u16) -> StatusClass {
    match status {
        200..=299 => StatusClass::Success,
        429 | 503 => StatusClass::RetryAfter,
        408 | 500 | 502 | 504 => StatusClass::Transient,
        501 | 505 => StatusClass::Fatal,
        _ => StatusClass::Fatal,
    }
}

/// Parses `Retry-After`: either delta-seconds or an HTTP-date.
pub fn parse_retry_after(value: &str, now_unix: u64) -> Option<Duration> {
    let value = value.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let at = parse_http_date(value)?;
    Some(Duration::from_secs(at.saturating_sub(now_unix)))
}

/// Bounded exponential backoff. `jitter` is a caller-supplied random value in
/// `[0, 1]`, kept as a parameter so the schedule is deterministic in tests.
#[derive(Debug, Clone)]
pub struct Backoff {
    max_retries: u32,
    attempt: u32,
}

impl Backoff {
    pub fn new(max_retries: u32) -> Self {
        Backoff {
            max_retries,
            attempt: 0,
        }
    }

    pub fn attempt(&self) -> u32 {
        self.attempt
    }

    pub fn exhausted(&self) -> bool {
        self.attempt >= self.max_retries
    }

    /// Returns the delay before the next attempt, or `None` when the retry
    /// budget is spent or the server asked for an unreasonably long wait.
    pub fn next(&mut self, retry_after: Option<Duration>, jitter: f64) -> Option<Duration> {
        if self.exhausted() {
            return None;
        }
        let shift = self.attempt.min(10);
        let base_ms = (BASE_DELAY.as_millis() as u64) << shift;
        let capped = Duration::from_millis(base_ms.min(MAX_DELAY.as_millis() as u64));
        let jitter = jitter.clamp(0.0, 1.0);
        // +/- 25 % jitter keeps many workers from retrying in lockstep.
        let with_jitter =
            Duration::from_millis((capped.as_millis() as f64 * (0.75 + 0.5 * jitter)) as u64);

        let delay = match retry_after {
            Some(requested) if requested > MAX_RETRY_AFTER => {
                self.attempt += 1;
                return None;
            }
            Some(requested) => requested.max(with_jitter),
            None => with_jitter,
        };
        self.attempt += 1;
        Some(delay.min(MAX_RETRY_AFTER))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_statuses() {
        assert_eq!(classify_status(206), StatusClass::Success);
        assert_eq!(classify_status(200), StatusClass::Success);
        assert_eq!(classify_status(429), StatusClass::RetryAfter);
        assert_eq!(classify_status(503), StatusClass::RetryAfter);
        assert_eq!(classify_status(500), StatusClass::Transient);
        assert_eq!(classify_status(504), StatusClass::Transient);
        assert_eq!(classify_status(401), StatusClass::Fatal);
        assert_eq!(classify_status(403), StatusClass::Fatal);
        assert_eq!(classify_status(404), StatusClass::Fatal);
        assert_eq!(classify_status(416), StatusClass::Fatal);
        assert_eq!(classify_status(505), StatusClass::Fatal);
    }

    #[test]
    fn parses_retry_after_seconds_and_dates() {
        assert_eq!(parse_retry_after("120", 0), Some(Duration::from_secs(120)));
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:50:37 GMT", 784_111_777),
            Some(Duration::from_secs(60))
        );
        assert_eq!(parse_retry_after("soon", 0), None);
        // A date in the past means "retry now", never a negative delay.
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT", 784_111_777),
            Some(Duration::ZERO)
        );
    }

    #[test]
    fn backs_off_exponentially_within_the_cap() {
        let mut b = Backoff::new(6);
        let mut delays = Vec::new();
        while let Some(d) = b.next(None, 0.5) {
            delays.push(d);
        }
        assert_eq!(delays.len(), 6);
        for pair in delays.windows(2) {
            let back = pair[0].as_millis() as f64;
            // jitter of 0.5 disables the random factor exactly.
            assert!(pair[1].as_millis() as f64 >= back, "{delays:?}");
        }
        assert!(delays.last().unwrap() <= &MAX_DELAY);
        assert!(b.exhausted());
        assert_eq!(b.next(None, 0.5), None);
    }

    #[test]
    fn jitter_stays_within_bounds() {
        let mut low = Backoff::new(1);
        let mut high = Backoff::new(1);
        let low_delay = low.next(None, 0.0).unwrap();
        let high_delay = high.next(None, 1.0).unwrap();
        assert!(low_delay < high_delay);
    }

    #[test]
    fn respects_retry_after() {
        let mut b = Backoff::new(3);
        let d = b.next(Some(Duration::from_secs(7)), 0.5).unwrap();
        assert_eq!(d, Duration::from_secs(7));
        // Retry-After never shrinks the normal backoff.
        let mut b = Backoff::new(4);
        let _ = b.next(None, 0.5);
        let d = b.next(Some(Duration::from_millis(1)), 0.5).unwrap();
        assert!(d >= BASE_DELAY);
    }

    #[test]
    fn refuses_an_absurd_retry_after() {
        let mut b = Backoff::new(3);
        assert_eq!(b.next(Some(Duration::from_secs(86_400)), 0.5), None);
    }
}
