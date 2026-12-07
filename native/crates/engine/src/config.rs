//! Engine settings and their hard limits (PRD 7.2, 12).

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Connection counts the user may select per file (PRD ENG-006).
/// Above eight, extra connections mostly help long-fat links and servers that
/// throttle per connection; the transfer layer backs off on 429/503.
pub const CONNECTION_CHOICES: [u8; 8] = [1, 2, 4, 6, 8, 10, 12, 16];
/// Hard cap per file.
pub const MAX_CONNECTIONS_PER_FILE: u8 = 16;
/// Hard cap of concurrent HTTP workers across all jobs.
pub const MAX_GLOBAL_WORKERS: usize = 64;
/// Segments below this size are not created (PRD ENG-007, 12).
///
/// Small segments plus a work queue let a fast connection take over the tail
/// of a slow one, which is what keeps all connections busy until the end.
pub const MIN_SEGMENT_BYTES: u64 = 2 * 1024 * 1024;
/// The user-facing floor for "start segmented downloads at"; below it the
/// per-request overhead can outweigh the parallelism for small files.
pub const MIN_MULTI_CONNECTION_THRESHOLD_BYTES: u64 = 8 * 1024 * 1024;
/// Default size below which a file is fetched with one connection.
pub const DEFAULT_MULTI_CONNECTION_THRESHOLD_BYTES: u64 = 16 * 1024 * 1024;
/// Streaming buffer bounds (PRD ENG-008).
pub const MIN_BUFFER_BYTES: usize = 64 * 1024;
pub const MAX_BUFFER_BYTES: usize = 256 * 1024;
/// Default number of simultaneously active downloads.
pub const DEFAULT_MAX_CONCURRENT_DOWNLOADS: u8 = 3;
/// Upper bound accepted for the active-download setting.
pub const MAX_CONCURRENT_DOWNLOADS: u8 = 6;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub download_dir: PathBuf,
    pub per_file_connections: u8,
    pub max_concurrent_downloads: u8,
    pub global_speed_limit_bps: Option<u64>,
    pub per_download_speed_limit_bps: Option<u64>,
    pub multi_connection_threshold_bytes: u64,
    pub target_segment_bytes: u64,
    pub max_retries: u32,
    pub read_buffer_bytes: usize,
    /// Manual downloads from private/loopback addresses require this explicit
    /// opt-in; automatic capture never allows them (PRD ENG-003, 10.1).
    pub allow_private_network_manual: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            download_dir: default_download_dir(),
            // Eight sockets by default: the fastest safe default for a home
            // link, short of the 16-connection Turbo preset in the dashboard.
            per_file_connections: 8,
            max_concurrent_downloads: DEFAULT_MAX_CONCURRENT_DOWNLOADS,
            global_speed_limit_bps: None,
            per_download_speed_limit_bps: None,
            multi_connection_threshold_bytes: DEFAULT_MULTI_CONNECTION_THRESHOLD_BYTES,
            target_segment_bytes: MIN_SEGMENT_BYTES,
            max_retries: 5,
            read_buffer_bytes: 128 * 1024,
            allow_private_network_manual: false,
        }
    }
}

fn default_download_dir() -> PathBuf {
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join("Downloads");
    }
    std::env::temp_dir()
}

/// Result of clamping a settings payload coming from the extension.
#[derive(Debug, Clone, PartialEq)]
pub struct SanitizedSettings {
    pub settings: Settings,
    /// Human-readable list of values that were adjusted, for the UI to show.
    pub adjustments: Vec<String>,
}

impl Settings {
    /// Clamps every value into the documented safe range. A settings message is
    /// untrusted input, so no value is accepted verbatim.
    pub fn sanitize(mut self) -> SanitizedSettings {
        let mut adjustments = Vec::new();

        if !CONNECTION_CHOICES.contains(&self.per_file_connections) {
            let clamped = *CONNECTION_CHOICES
                .iter()
                .min_by_key(|c| (**c as i32 - self.per_file_connections as i32).abs())
                .expect("choices are non-empty");
            adjustments.push(format!(
                "perFileConnections {} -> {}",
                self.per_file_connections, clamped
            ));
            self.per_file_connections = clamped;
        }

        if self.max_concurrent_downloads == 0
            || self.max_concurrent_downloads > MAX_CONCURRENT_DOWNLOADS
        {
            let clamped = self
                .max_concurrent_downloads
                .clamp(1, MAX_CONCURRENT_DOWNLOADS);
            adjustments.push(format!(
                "maxConcurrentDownloads {} -> {}",
                self.max_concurrent_downloads, clamped
            ));
            self.max_concurrent_downloads = clamped;
        }

        if self.target_segment_bytes < MIN_SEGMENT_BYTES {
            adjustments.push(format!(
                "targetSegmentBytes {} -> {}",
                self.target_segment_bytes, MIN_SEGMENT_BYTES
            ));
            self.target_segment_bytes = MIN_SEGMENT_BYTES;
        }

        if self.multi_connection_threshold_bytes < MIN_MULTI_CONNECTION_THRESHOLD_BYTES {
            adjustments.push(format!(
                "multiConnectionThresholdBytes {} -> {}",
                self.multi_connection_threshold_bytes, MIN_MULTI_CONNECTION_THRESHOLD_BYTES
            ));
            self.multi_connection_threshold_bytes = MIN_MULTI_CONNECTION_THRESHOLD_BYTES;
        }

        if self.read_buffer_bytes < MIN_BUFFER_BYTES || self.read_buffer_bytes > MAX_BUFFER_BYTES {
            let clamped = self
                .read_buffer_bytes
                .clamp(MIN_BUFFER_BYTES, MAX_BUFFER_BYTES);
            adjustments.push(format!(
                "readBufferBytes {} -> {}",
                self.read_buffer_bytes, clamped
            ));
            self.read_buffer_bytes = clamped;
        }

        if self.max_retries > 10 {
            adjustments.push(format!("maxRetries {} -> 10", self.max_retries));
            self.max_retries = 10;
        }

        for (name, value) in [
            ("globalSpeedLimitBps", self.global_speed_limit_bps),
            (
                "perDownloadSpeedLimitBps",
                self.per_download_speed_limit_bps,
            ),
        ] {
            if let Some(v) = value {
                if v == 0 {
                    adjustments.push(format!("{name} 0 -> unlimited"));
                }
            }
        }
        self.global_speed_limit_bps = self.global_speed_limit_bps.filter(|v| *v > 0);
        self.per_download_speed_limit_bps = self.per_download_speed_limit_bps.filter(|v| *v > 0);

        if self.download_dir.as_os_str().is_empty() {
            self.download_dir = default_download_dir();
            adjustments.push("downloadDir <empty> -> default".into());
        }

        SanitizedSettings {
            settings: self,
            adjustments,
        }
    }

    /// Number of segments the scheduler may use for a `total` byte file.
    ///
    /// The PRD requires the worker count to be the minimum of the user setting,
    /// the hard caps and the number of segments of at least the minimum segment
    /// size that fit in the file, so tiny files never get tiny segments.
    pub fn worker_count_for(&self, total: u64) -> u8 {
        if total < self.multi_connection_threshold_bytes {
            return 1;
        }
        let seg = self.target_segment_bytes.max(MIN_SEGMENT_BYTES);
        let by_size = (total / seg)
            .max(1)
            .min(u64::from(MAX_CONNECTIONS_PER_FILE)) as u8;
        self.per_file_connections.min(by_size).max(1)
    }

    /// Number of segments to persist for a segmented transfer.
    ///
    /// More segments than workers: each worker pulls the next one from a shared
    /// queue, so a connection that runs ahead keeps downloading while a slower
    /// one finishes its current range instead of leaving the link idle. Capped
    /// so a huge file cannot create an unbounded number of rows or requests.
    pub fn segment_count_for(&self, total: u64) -> u8 {
        if total == 0 {
            return 0;
        }
        let workers = u64::from(self.worker_count_for(total));
        let by_min = (total / MIN_SEGMENT_BYTES).max(1);
        // Four segments per worker give work stealing room to run ahead
        // without turning a huge file into a request per megabyte.
        let desired = workers * 4;
        by_min.min(desired).clamp(1, 128) as u8
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_favour_speed_but_stay_safe() {
        let s = Settings::default();
        assert_eq!(s.per_file_connections, 8);
        assert_eq!(s.max_concurrent_downloads, 3);
        assert_eq!(s.target_segment_bytes, MIN_SEGMENT_BYTES);
        assert_eq!(s.read_buffer_bytes, 128 * 1024);
        assert_eq!(
            s.multi_connection_threshold_bytes,
            DEFAULT_MULTI_CONNECTION_THRESHOLD_BYTES
        );
    }

    #[test]
    fn clamps_illegal_connection_counts() {
        let s = Settings {
            per_file_connections: 5,
            ..Settings::default()
        }
        .sanitize();
        assert_eq!(s.settings.per_file_connections, 4);
        assert!(!s.adjustments.is_empty());
    }

    #[test]
    fn enforces_the_hard_connection_cap() {
        let s = Settings {
            per_file_connections: 200,
            ..Settings::default()
        }
        .sanitize();
        assert_eq!(s.settings.per_file_connections, MAX_CONNECTIONS_PER_FILE);
    }

    #[test]
    fn rejects_tiny_segments_and_buffers() {
        let s = Settings {
            target_segment_bytes: 1024,
            multi_connection_threshold_bytes: 1,
            read_buffer_bytes: 16,
            ..Settings::default()
        }
        .sanitize();
        assert_eq!(s.settings.target_segment_bytes, MIN_SEGMENT_BYTES);
        assert_eq!(
            s.settings.multi_connection_threshold_bytes,
            MIN_MULTI_CONNECTION_THRESHOLD_BYTES
        );
        assert_eq!(s.settings.read_buffer_bytes, MIN_BUFFER_BYTES);
    }

    #[test]
    fn zero_speed_limit_means_unlimited() {
        let s = Settings {
            global_speed_limit_bps: Some(0),
            per_download_speed_limit_bps: Some(0),
            ..Settings::default()
        }
        .sanitize();
        assert_eq!(s.settings.global_speed_limit_bps, None);
        assert_eq!(s.settings.per_download_speed_limit_bps, None);
    }

    #[test]
    fn small_files_use_one_connection() {
        let s = Settings::default();
        assert_eq!(s.worker_count_for(1024), 1);
        assert_eq!(s.worker_count_for(8 * 1024 * 1024), 1);
    }

    #[test]
    fn worker_count_is_capped_by_file_size() {
        let s = Settings::default();
        // 40 MiB at 2 MiB segments: 20 fit, but the default is 8 connections.
        assert_eq!(s.worker_count_for(40 * 1024 * 1024), 8);
        assert_eq!(s.worker_count_for(80 * 1024 * 1024), 8);
        // 16 MiB with a 4-connection setting: four full segments fit.
        let s = Settings {
            per_file_connections: 4,
            multi_connection_threshold_bytes: 8 * 1024 * 1024,
            ..Settings::default()
        };
        assert_eq!(s.worker_count_for(16 * 1024 * 1024), 4);
    }

    #[test]
    fn sixteen_connections_is_the_ceiling() {
        let s = Settings {
            per_file_connections: 16,
            ..Settings::default()
        };
        assert_eq!(s.worker_count_for(4 * 1024 * 1024 * 1024), 16);
        assert!(s.worker_count_for(u64::MAX / 2) <= MAX_CONNECTIONS_PER_FILE);
    }

    #[test]
    fn segmented_plans_hold_more_segments_than_workers() {
        let s = Settings::default();
        // 100 MiB: 50 chunks of 2 MiB for 8 workers, so fast connections can
        // take over the tail.
        assert_eq!(s.segment_count_for(100 * 1024 * 1024), 32);
        assert_eq!(s.segment_count_for(16 * 1024 * 1024), 8);
        assert!(u64::from(s.segment_count_for(100 * 1024 * 1024 * 1024)) <= 128);
        assert!(s.segment_count_for(16 * 1024 * 1024) >= s.worker_count_for(16 * 1024 * 1024));
        assert_eq!(s.segment_count_for(0), 0);
    }
}
