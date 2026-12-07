//! Byte-range partitioning for segmented transfers (PRD ENG-005/006/007, 12).
//!
//! All arithmetic uses `u128` internally so that a very large `total` (up to
//! `u64::MAX`) cannot overflow the end offset.

/// One segment of the representation. `end` is inclusive, matching
/// `Content-Range` semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Segment {
    pub index: u32,
    pub start: u64,
    /// Inclusive end offset.
    pub end: u64,
}

impl Segment {
    pub fn len(&self) -> u64 {
        self.end - self.start + 1
    }

    pub fn is_empty(&self) -> bool {
        false
    }

    /// The `Range` header value for this segment.
    pub fn range_header(&self) -> String {
        format!("bytes={}-{}", self.start, self.end)
    }
}

/// Splits `total` bytes into exactly `count` contiguous segments.
///
/// Guarantees checked by the tests: `count` segments, first start is 0, last
/// end is `total - 1`, no gaps, no overlaps, no zero-length segment.
pub fn partition(total: u64, count: u8) -> Vec<Segment> {
    assert!(total > 0, "cannot partition an empty representation");
    let total = u128::from(total);
    // Fewer bytes than segments would otherwise create zero-length ranges.
    let count = u32::from(count.max(1)).min(total as u32);
    let base = total / u128::from(count);
    let remainder = total % u128::from(count);

    let mut segments = Vec::with_capacity(count as usize);
    let mut offset = 0u128;
    for index in 0..count {
        let len = base + if u128::from(index) < remainder { 1 } else { 0 };
        let start = offset;
        let end = offset + len - 1;
        segments.push(Segment {
            index,
            start: start as u64,
            end: end as u64,
        });
        offset = end + 1;
    }
    segments
}

/// Number of segments that are at least `min_len` bytes long for `total`.
pub fn whole_segments(total: u64, min_len: u64) -> u8 {
    if total == 0 || min_len == 0 {
        return 0;
    }
    (total / min_len).min(u64::from(u8::MAX)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    fn assert_partition_is_sound(total: u64, count: u8) {
        let parts = partition(total, count);
        assert_eq!(
            parts.len(),
            usize::from(count).min(usize::try_from(total).unwrap_or(usize::MAX))
        );
        assert_eq!(parts[0].start, 0);
        assert_eq!(parts.last().unwrap().end, total - 1);
        let mut expected_next = 0u64;
        let mut sum = 0u128;
        for (i, part) in parts.iter().enumerate() {
            assert_eq!(part.index, i as u32);
            assert_eq!(part.start, expected_next, "gap or overlap at {i}");
            assert!(part.end >= part.start, "inverted segment {i}");
            assert!(!part.is_empty());
            expected_next = part.end + 1;
            sum += u128::from(part.len());
        }
        assert_eq!(
            sum,
            u128::from(total),
            "segments must cover the file exactly"
        );
        assert_eq!(expected_next, total);
    }

    #[test]
    fn partitions_evenly_and_unevenly() {
        assert_partition_is_sound(100, 4);
        assert_partition_is_sound(101, 4);
        assert_partition_is_sound(103, 4);
        assert_partition_is_sound(33 * MIB + 7, 8);
        assert_partition_is_sound(8 * MIB, 4);
        assert_partition_is_sound(5, 8);
        assert_partition_is_sound(1, 1);
        assert_partition_is_sound(1, 8);
    }

    #[test]
    fn does_not_overflow_a_huge_total() {
        assert_partition_is_sound(u64::MAX, 8);
        assert_partition_is_sound(u64::MAX / 2, 7);
    }

    #[test]
    fn remainder_bytes_go_to_the_leading_segments() {
        let parts = partition(10, 4);
        let lens: Vec<u64> = parts.iter().map(|p| p.len()).collect();
        assert_eq!(lens, vec![3, 3, 2, 2]);
    }

    #[test]
    fn produces_http_range_headers() {
        let parts = partition(1000, 2);
        assert_eq!(parts[0].range_header(), "bytes=0-499");
        assert_eq!(parts[1].range_header(), "bytes=500-999");
    }

    #[test]
    fn counts_only_whole_minimum_segments() {
        assert_eq!(whole_segments(32 * MIB, 8 * MIB), 4);
        assert_eq!(whole_segments(31 * MIB, 8 * MIB), 3);
        assert_eq!(whole_segments(7 * MIB, 8 * MIB), 0);
        assert_eq!(whole_segments(0, 8 * MIB), 0);
    }
}
