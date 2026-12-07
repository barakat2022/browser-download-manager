//! Filename and destination safety (PRD 10.8, UI-006, acceptance 11).
//!
//! Every name that reaches the filesystem passes through `sanitize_filename`,
//! and every destination is proven to live directly inside the configured
//! directory. A name from a server or a web page is untrusted input.

use crate::error::{EngineError, EngineResult};
use std::path::{Path, PathBuf};

/// Conservative limit, well below the Windows MAX_PATH budget once the
/// download directory is prepended.
pub const MAX_FILENAME_CHARS: usize = 150;

const RESERVED_STEMS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn is_reserved(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    RESERVED_STEMS.contains(&upper.as_str())
}

/// Turns an untrusted name into a single safe Windows file name.
///
/// * any directory component is discarded, so `../../x` becomes `x`;
/// * control characters and `<>:"/\|?*` become `_`;
/// * trailing dots and spaces are trimmed (Windows silently drops them);
/// * device names such as `CON` or `COM1.txt` are prefixed;
/// * the result is truncated while preserving a short extension.
pub fn sanitize_filename(raw: &str, fallback: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or(raw);

    let mut cleaned: String = last
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();

    cleaned = cleaned
        .trim()
        .trim_end_matches(['.', ' '])
        .trim_start()
        .to_string();

    if cleaned.chars().all(|c| c == '.') {
        cleaned.clear();
    }
    if cleaned.is_empty() {
        cleaned = sanitize_filename(fallback, "download");
        if cleaned.is_empty() || cleaned == "download" {
            return "download".to_string();
        }
        return cleaned;
    }

    let stem = cleaned.split('.').next().unwrap_or(&cleaned).to_string();
    if is_reserved(&stem) {
        cleaned = format!("_{cleaned}");
    }

    if cleaned.chars().count() > MAX_FILENAME_CHARS {
        let ext_start = cleaned
            .rfind('.')
            .filter(|i| cleaned.len() - i <= 16 && *i > 0)
            .unwrap_or(cleaned.len());
        let ext = cleaned[ext_start..].to_string();
        let stem: String = cleaned[..ext_start]
            .chars()
            .take(MAX_FILENAME_CHARS.saturating_sub(ext.chars().count()))
            .collect();
        let stem = stem.trim_end_matches(['.', ' ']).to_string();
        cleaned = if stem.is_empty() {
            ext.trim_start_matches('.').to_string()
        } else {
            format!("{stem}{ext}")
        };
    }

    cleaned
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(hi << 4 | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

/// Parses `Content-Disposition` (RFC 6266) for a suggested filename,
/// preferring the RFC 5987 `filename*` form.
pub fn filename_from_content_disposition(value: &str) -> Option<String> {
    let mut plain: Option<String> = None;
    let mut extended: Option<String> = None;

    for part in split_parameters(value) {
        // `attachment` (no `=`) is not a parameter; unknown parameters are
        // skipped rather than aborting the whole header.
        let Some((name, raw_value)) = part.split_once('=') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let raw_value = raw_value.trim();
        match name.as_str() {
            "filename*" => {
                extended = decode_ext_value(raw_value);
            }
            "filename" => {
                plain = Some(unquote(raw_value));
            }
            _ => {}
        }
    }

    extended.or(plain).filter(|f| !f.trim().is_empty())
}

/// Splits `type; a=b; c="d;e"` on semicolons outside quoted strings.
fn split_parameters(value: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut escaped = false;
    for c in value.chars() {
        if escaped {
            current.push(c);
            escaped = false;
            continue;
        }
        match c {
            '\\' if quoted => {
                current.push(c);
                escaped = true;
            }
            '"' => {
                quoted = !quoted;
                current.push(c);
            }
            ';' if !quoted => {
                parts.push(current.trim().to_string());
                current.clear();
            }
            _ => current.push(c),
        }
    }
    if !current.trim().is_empty() {
        parts.push(current.trim().to_string());
    }
    parts
}

fn unquote(value: &str) -> String {
    let value = value.trim();
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        let inner = &value[1..value.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut escaped = false;
        for c in inner.chars() {
            if escaped {
                out.push(c);
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else {
                out.push(c);
            }
        }
        out
    } else {
        value.to_string()
    }
}

/// `UTF-8''name%20here` or `ISO-8859-1''name`. Anything else is ignored: an
/// unknown charset is not guessed.
fn decode_ext_value(raw: &str) -> Option<String> {
    let raw = raw.trim().trim_matches('"');
    let mut parts = raw.splitn(3, '\'');
    let charset = parts.next()?.to_ascii_lowercase();
    let _lang = parts.next()?;
    let encoded = parts.next()?;
    let bytes = percent_decode(encoded);
    match charset.as_str() {
        "utf-8" => String::from_utf8(bytes).ok(),
        "iso-8859-1" => Some(bytes.into_iter().map(char::from).collect()),
        _ => None,
    }
}

/// Suggests a filename from a URL path (query ignored, percent-decoded).
pub fn filename_from_url_path(path: &str) -> Option<String> {
    let path = path.split('?').next().unwrap_or(path);
    let segment = path.rsplit('/').find(|s| !s.is_empty())?;
    let decoded = String::from_utf8(percent_decode(segment)).ok()?;
    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CollisionPolicy {
    /// Keep both files: `name (1).ext`.
    AutoRename,
    /// Report the collision and let the user decide (no file is touched).
    Ask,
    /// Only ever used after an explicit confirmation in the UI.
    Replace,
}

/// Resolves a destination for `filename` directly inside `dir`.
///
/// The returned path always has `dir` as its parent and its file name is the
/// sanitized name, so no untrusted input can escape the directory.
pub fn resolve_destination(
    dir: &Path,
    filename: &str,
    policy: CollisionPolicy,
) -> EngineResult<PathBuf> {
    let safe = sanitize_filename(filename, "download");
    let candidate = dir.join(&safe);

    if candidate.parent() != Some(dir) {
        return Err(EngineError::path_rejected(
            "destination escapes the download directory",
        ));
    }
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(EngineError::path_rejected(
            "destination contains a parent component",
        ));
    }
    if !candidate.exists() {
        return Ok(candidate);
    }

    match policy {
        CollisionPolicy::Replace => Ok(candidate),
        CollisionPolicy::Ask => Err(EngineError::path_rejected("destination already exists")),
        CollisionPolicy::AutoRename => {
            let (stem, ext) = match safe.rfind('.') {
                Some(i) if i > 0 => (safe[..i].to_string(), safe[i..].to_string()),
                _ => (safe.clone(), String::new()),
            };
            for n in 1..=1000 {
                let candidate = dir.join(format!("{stem} ({n}){ext}"));
                if candidate.parent() != Some(dir) {
                    return Err(EngineError::path_rejected(
                        "destination escapes the download directory",
                    ));
                }
                if !candidate.exists() {
                    return Ok(candidate);
                }
            }
            Err(EngineError::path_rejected(
                "too many files with the same name",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::ReasonCode;
    use std::fs;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bdm-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn strips_directory_components() {
        assert_eq!(sanitize_filename("../../etc/passwd", "f"), "passwd");
        assert_eq!(
            sanitize_filename(r"..\..\Windows\System32\evil.exe", "f"),
            "evil.exe"
        );
        assert_eq!(sanitize_filename("/abs/path/file.txt", "f"), "file.txt");
    }

    #[test]
    fn replaces_invalid_characters() {
        assert_eq!(
            sanitize_filename("a<b>c:d\"e|f?g*h.txt", "f"),
            "a_b_c_d_e_f_g_h.txt"
        );
        assert_eq!(sanitize_filename("tab\there.txt", "f"), "tab_here.txt");
        assert_eq!(sanitize_filename("nul\u{0}byte.txt", "f"), "nul_byte.txt");
    }

    #[test]
    fn trims_trailing_dots_and_spaces() {
        assert_eq!(sanitize_filename("file.txt...  ", "f"), "file.txt");
        assert_eq!(sanitize_filename("   spaced.txt   ", "f"), "spaced.txt");
    }

    #[test]
    fn prevents_windows_device_names() {
        assert_eq!(sanitize_filename("CON", "f"), "_CON");
        assert_eq!(sanitize_filename("con.txt", "f"), "_con.txt");
        assert_eq!(sanitize_filename("LPT1.log", "f"), "_LPT1.log");
        assert_eq!(sanitize_filename("console.txt", "f"), "console.txt");
    }

    #[test]
    fn falls_back_for_empty_and_dot_names() {
        assert_eq!(sanitize_filename("", "fallback.bin"), "fallback.bin");
        assert_eq!(sanitize_filename("...", "fallback.bin"), "fallback.bin");
        assert_eq!(sanitize_filename("///", "fallback.bin"), "fallback.bin");
    }

    #[test]
    fn truncates_long_names_but_keeps_the_extension() {
        let long = format!("{}.zip", "a".repeat(400));
        let name = sanitize_filename(&long, "f");
        assert!(name.chars().count() <= MAX_FILENAME_CHARS, "{name}");
        assert!(name.ends_with(".zip"), "{name}");
    }

    #[test]
    fn parses_a_quoted_content_disposition() {
        assert_eq!(
            filename_from_content_disposition(r#"attachment; filename="report final.pdf""#)
                .as_deref(),
            Some("report final.pdf")
        );
    }

    #[test]
    fn prefers_the_extended_filename() {
        let header =
            "attachment; filename=\"fallback.zip\"; filename*=UTF-8''%D9%85%D9%84%D9%81.zip";
        assert_eq!(
            filename_from_content_disposition(header).as_deref(),
            Some("ملف.zip")
        );
    }

    #[test]
    fn decodes_iso_8859_1_filenames() {
        let header = "attachment; filename*=ISO-8859-1''caf%E9.txt";
        assert_eq!(
            filename_from_content_disposition(header).as_deref(),
            Some("café.txt")
        );
    }

    #[test]
    fn ignores_unknown_charsets() {
        let header = "attachment; filename*=UTF-16''x.txt";
        assert_eq!(filename_from_content_disposition(header), None);
    }

    #[test]
    fn unescapes_quoted_filenames() {
        assert_eq!(
            filename_from_content_disposition(r#"attachment; filename="a\"b.txt""#).as_deref(),
            Some("a\"b.txt")
        );
    }

    #[test]
    fn ignores_headers_without_a_filename() {
        assert_eq!(filename_from_content_disposition("attachment"), None);
        assert_eq!(filename_from_content_disposition("inline; size=10"), None);
    }

    #[test]
    fn suggests_a_filename_from_a_url_path() {
        assert_eq!(
            filename_from_url_path("/files/report%20final.pdf?token=secret").as_deref(),
            Some("report final.pdf")
        );
        assert_eq!(filename_from_url_path("/").as_deref(), None);
        assert_eq!(filename_from_url_path("").as_deref(), None);
    }

    #[test]
    fn resolves_inside_the_directory_only() {
        let dir = temp_dir("resolve");
        let path =
            resolve_destination(&dir, "../../escape.txt", CollisionPolicy::AutoRename).unwrap();
        assert_eq!(path, dir.join("escape.txt"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn renames_on_collision() {
        let dir = temp_dir("collision");
        fs::write(dir.join("a.txt"), b"x").unwrap();
        let path = resolve_destination(&dir, "a.txt", CollisionPolicy::AutoRename).unwrap();
        assert_eq!(path.file_name().unwrap(), "a (1).txt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn asks_on_collision_without_touching_the_file() {
        let dir = temp_dir("collision-ask");
        fs::write(dir.join("b.txt"), b"x").unwrap();
        let err = resolve_destination(&dir, "b.txt", CollisionPolicy::Ask).unwrap_err();
        assert_eq!(err.code, ReasonCode::PathRejected);
        assert_eq!(fs::read(dir.join("b.txt")).unwrap(), b"x");
        let _ = fs::remove_dir_all(&dir);
    }
}
