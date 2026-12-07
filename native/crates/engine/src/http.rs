//! HTTP access for the engine: preflight probe, manual redirect handling with
//! SSRF and credential policy, and range requests (PRD ENG-004, ENG-011,
//! ENG-012, ENG-013, AUTH-005).
//!
//! Redirects are followed here rather than by `reqwest`, because every hop has
//! to be re-validated (scheme, address scope) and cookies must never be sent
//! to a different origin.

use crate::error::{EngineError, EngineResult};
use crate::url_policy::{self, AcceptedUrl, UrlMode};
use crate::validate::{check_probe_response, ProbeFacts, ProbeResponse};
use protocol::ReasonCode;
use reqwest::header::{self, HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Response, StatusCode};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

/// At most five hops; a longer chain is treated as a failure, not followed.
pub const MAX_REDIRECTS: usize = 5;
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
pub const READ_TIMEOUT: Duration = Duration::from_secs(60);
pub const USER_AGENT: &str = "BrowserDownloadManager/0.1 (native engine)";

/// Cookies for one exact origin, held in memory only (PRD AUTH-002/004).
#[derive(Clone)]
pub struct OriginCookies {
    /// `scheme://host:port`, exactly the origin the user consented to.
    pub origin: String,
    pairs: Vec<(String, String)>,
}

impl OriginCookies {
    pub fn new(url: &Url, pairs: Vec<(String, String)>) -> Self {
        OriginCookies {
            origin: origin_of(url),
            pairs,
        }
    }

    fn header_value(&self) -> Option<HeaderValue> {
        if self.pairs.is_empty() {
            return None;
        }
        let joined = self
            .pairs
            .iter()
            // Cookie values are validated: a value with control characters,
            // semicolons or newlines could inject a header.
            .filter(|(name, value)| {
                !name.is_empty()
                    && !name.contains([';', '=', ' ', '\r', '\n', '\t'])
                    && !value.contains(['\r', '\n', '\0'])
            })
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ");
        if joined.is_empty() {
            return None;
        }
        HeaderValue::from_str(&joined).ok()
    }
}

/// Everything a request needs besides the URL: how strict the URL policy is,
/// and whether cookies may be attached.
#[derive(Clone)]
pub struct RequestContext {
    pub mode: UrlMode,
    pub allow_private_manual: bool,
    pub cookies: Option<OriginCookies>,
}

impl Default for RequestContext {
    fn default() -> Self {
        RequestContext::automatic()
    }
}

impl RequestContext {
    pub fn automatic() -> Self {
        RequestContext {
            mode: UrlMode::Automatic,
            allow_private_manual: false,
            cookies: None,
        }
    }

    pub fn manual(allow_private_manual: bool) -> Self {
        RequestContext {
            mode: UrlMode::Manual,
            allow_private_manual,
            cookies: None,
        }
    }
}

/// The origin key (`scheme://host:port`) used for cookie scoping.
pub fn origin_of(url: &Url) -> String {
    match url.port() {
        Some(port) => format!(
            "{}://{}:{}",
            url.scheme(),
            url.host_str().unwrap_or(""),
            port
        ),
        None => format!(
            "{}://{}:{}",
            url.scheme(),
            url.host_str().unwrap_or(""),
            url.port_or_known_default().unwrap_or(0)
        ),
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let name = HeaderName::from_bytes(name.as_bytes()).ok()?;
    headers.get(name).and_then(|v| v.to_str().ok())
}

#[derive(Clone)]
pub struct HttpEngine {
    client: Client,
}

impl HttpEngine {
    pub fn new() -> EngineResult<Self> {
        let client = Client::builder()
            .user_agent(USER_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT)
            // Keep every parallel range connection warm between segments, and
            // never Nagle-delay a 64 KiB chunk behind the next one.
            .pool_max_idle_per_host(32)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .build()
            .map_err(|e| {
                EngineError::new(
                    ReasonCode::NetworkOffline,
                    format!("cannot build HTTP client: {e}"),
                )
            })?;
        Ok(HttpEngine { client })
    }

    /// Checks an address list before a connection is attempted.
    ///
    /// `reqwest` resolves names itself, so this is the authoritative guard for
    /// literal and pre-resolved addresses. The engine re-validates every
    /// redirect hop with the same function.
    async fn check_target(&self, url: &Url, ctx: &RequestContext) -> EngineResult<()> {
        let accepted: AcceptedUrl = url_policy::parse_url(url.as_str())?;
        url_policy::check_literal_address(&accepted, ctx.mode, ctx.allow_private_manual)?;
        if accepted.literal_ip.is_none() {
            let host = accepted.host.clone();
            let port = accepted.port;
            let addresses: Vec<IpAddr> = tokio::task::spawn_blocking(move || {
                url_policy::resolve_host(&host, port).unwrap_or_default()
            })
            .await
            .unwrap_or_default();
            url_policy::check_resolved(&accepted, &addresses, ctx.mode, ctx.allow_private_manual)?;
        }
        Ok(())
    }

    fn cookies_for(&self, url: &Url, ctx: &RequestContext) -> Option<HeaderValue> {
        let cookies = ctx.cookies.as_ref()?;
        if cookies.origin != origin_of(url) {
            // A redirect to another origin never receives the original
            // origin's cookies (PRD AUTH-005).
            return None;
        }
        cookies.header_value()
    }

    /// Sends a request, following up to `MAX_REDIRECTS` hops manually.
    ///
    /// `extra` headers are re-applied on every hop; cookies are attached only
    /// when the hop's origin matches the consented origin.
    pub async fn send(
        &self,
        method: reqwest::Method,
        url: &Url,
        extra: &[(&'static str, String)],
        ctx: &RequestContext,
    ) -> EngineResult<(Url, Response)> {
        let mut current = url.clone();
        for _hop in 0..=MAX_REDIRECTS {
            self.check_target(&current, ctx).await?;
            let mut request = self.client.request(method.clone(), current.clone());
            for (name, value) in extra {
                request = request.header(*name, value);
            }
            // Byte ranges must never be silently decompressed, which would
            // shift offsets (PRD ENG-011).
            request = request.header(header::ACCEPT_ENCODING, "identity");
            if let Some(cookies) = self.cookies_for(&current, ctx) {
                request = request.header(header::COOKIE, cookies);
            }
            let response = request.send().await.map_err(map_request_error)?;

            let status = response.status();
            if status.is_redirection() {
                let Some(location) = header_str(response.headers(), "location") else {
                    return Err(EngineError::new(
                        ReasonCode::HttpStatus,
                        format!("redirect {} without a Location header", status.as_u16()),
                    ));
                };
                let next = current.join(location).map_err(|_| {
                    EngineError::new(
                        ReasonCode::HttpStatus,
                        "redirect Location is not a valid URL",
                    )
                })?;
                let same = url_policy::same_origin(&current, &next);
                if !same {
                    let accepted = url_policy::parse_url(next.as_str())?;
                    if accepted.literal_ip.is_none() {
                        // Cross-origin hops get their own policy check.
                        let host = accepted.host.clone();
                        let port = accepted.port;
                        let addresses: Vec<IpAddr> = tokio::task::spawn_blocking(move || {
                            url_policy::resolve_host(&host, port).unwrap_or_default()
                        })
                        .await
                        .unwrap_or_default();
                        if addresses.iter().any(|ip| {
                            url_policy::check_address(
                                url_policy::classify_ip(*ip),
                                ctx.mode,
                                ctx.allow_private_manual,
                            )
                            .is_err()
                        }) {
                            return Err(EngineError::new(
                                ReasonCode::RedirectCrossOrigin,
                                "redirect target is not an allowed address",
                            ));
                        }
                    }
                }
                current = next;
                continue;
            }
            return Ok((current, response));
        }
        Err(EngineError::new(
            ReasonCode::HttpStatus,
            "too many redirects",
        ))
    }

    /// Preflight: a one-byte range GET that tells us whether segmented
    /// transfer is possible (PRD ENG-004).
    ///
    /// `HEAD` is never trusted on its own; it is not even used here, because a
    /// server may answer it inconsistently with `GET`.
    pub async fn probe(&self, url: &Url, ctx: &RequestContext) -> EngineResult<(Url, ProbeFacts)> {
        let (final_url, response) = self
            .send(
                reqwest::Method::GET,
                url,
                &[("Range", "bytes=0-0".to_string())],
                ctx,
            )
            .await?;
        let status = response.status().as_u16();
        let headers = response.headers().clone();

        if matches!(status, 401 | 403) {
            return Err(EngineError::new(
                ReasonCode::AuthRequired,
                format!("the server requires authentication (status {status})"),
            ));
        }
        if status == 429 || status >= 500 {
            return Err(EngineError::new(
                ReasonCode::HttpStatus,
                format!("the server answered {status} during the preflight"),
            ));
        }
        if status == 404 || status == 410 {
            return Err(EngineError::new(
                ReasonCode::HttpStatus,
                "the file was not found",
            ));
        }

        let facts = check_probe_response(ProbeResponse {
            status,
            content_range: header_str(&headers, "content-range"),
            content_length: header_str(&headers, "content-length")
                .and_then(|v| v.parse::<u64>().ok()),
            content_type: header_str(&headers, "content-type"),
            content_disposition: header_str(&headers, "content-disposition"),
            etag: header_str(&headers, "etag"),
            last_modified: header_str(&headers, "last-modified"),
            date: header_str(&headers, "date"),
        });
        // A 206 that does not describe the one byte we asked for is a broken
        // range implementation, not a reason to fall back to a single stream:
        // the offsets it would give us cannot be trusted (PRD ENG-010).
        if status == 206 && !facts.range_supported {
            return Err(EngineError::new(
                ReasonCode::RangeResponseInvalid,
                "the 206 probe response did not describe the requested range",
            ));
        }
        Ok((final_url, facts))
    }

    /// Opens a range request. The caller validates the response before any
    /// byte is written, and must drop the response to abort early.
    pub async fn open_range(
        &self,
        url: &Url,
        range: (u64, u64),
        if_range: Option<&str>,
        ctx: &RequestContext,
    ) -> EngineResult<(Url, Response)> {
        let value = format!("bytes={}-{}", range.0, range.1);
        let mut extra = vec![("Range", value)];
        if let Some(if_range) = if_range {
            // A strong validator only; the caller guarantees this.
            extra.push(("If-Range", if_range.to_string()));
        }
        let (final_url, response) = self.send(reqwest::Method::GET, url, &extra, ctx).await?;
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(EngineError::new(
                ReasonCode::AuthRequired,
                "the server no longer accepts this session",
            ));
        }
        Ok((final_url, response))
    }
}

impl HttpEngine {
    /// Opens a plain GET with no `Range` and no `If-Range`.
    ///
    /// Used only for a server that ignored the range probe: asking it for a
    /// range again would be meaningless, and a single stream cannot be
    /// resumed at an offset.
    pub async fn open_stream(
        &self,
        url: &Url,
        ctx: &RequestContext,
    ) -> EngineResult<(Url, Response)> {
        self.send(reqwest::Method::GET, url, &[], ctx).await
    }
}

fn map_request_error(e: reqwest::Error) -> EngineError {
    if e.is_timeout() {
        return EngineError::new(ReasonCode::NetworkOffline, "the connection timed out");
    }
    if e.is_connect() {
        return EngineError::new(ReasonCode::NetworkOffline, "the connection failed");
    }
    if e.is_body() || e.is_decode() {
        return EngineError::new(ReasonCode::NetworkOffline, "the transfer was interrupted");
    }
    EngineError::new(ReasonCode::HttpStatus, format!("request failed: {e}"))
}

#[derive(Debug, Clone, Default)]
pub struct ResponseFields {
    pub status: u16,
    pub content_range: Option<String>,
    pub content_length: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

/// Convenience wrapper used by the transfer layer.
pub fn fields_of(response: &Response) -> ResponseFields {
    let headers = response.headers();
    ResponseFields {
        status: response.status().as_u16(),
        content_range: header_str(headers, "content-range").map(str::to_string),
        content_length: header_str(headers, "content-length").and_then(|v| v.parse::<u64>().ok()),
        etag: header_str(headers, "etag").map(str::to_string),
        last_modified: header_str(headers, "last-modified").map(str::to_string),
    }
}

/// Shared client handle.
pub type SharedHttp = Arc<HttpEngine>;
