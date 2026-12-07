//! URL acceptance, address-scope policy and redirect rules (PRD ENG-002,
//! ENG-003, 10.1, AUTH-005).
//!
//! Every URL is untrusted input, even when the browser observed it: a web page
//! must not be able to use the extension and the native host as an SSRF
//! primitive against the local network or a cloud metadata service.

use crate::error::{EngineError, EngineResult};
use protocol::ReasonCode;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::Url;

/// Automatic capture is stricter than a user-initiated manual download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UrlMode {
    Automatic,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressScope {
    Public,
    Loopback,
    Private,
    LinkLocal,
    Multicast,
    Unspecified,
    Reserved,
    /// Cloud instance metadata endpoints (169.254.169.254, fd00:ec2::254).
    CloudMetadata,
}

impl AddressScope {
    pub fn is_public(self) -> bool {
        matches!(self, AddressScope::Public)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            AddressScope::Public => "public",
            AddressScope::Loopback => "loopback",
            AddressScope::Private => "private",
            AddressScope::LinkLocal => "link-local",
            AddressScope::Multicast => "multicast",
            AddressScope::Unspecified => "unspecified",
            AddressScope::Reserved => "reserved",
            AddressScope::CloudMetadata => "cloud-metadata",
        }
    }
}

const METADATA_V4: Ipv4Addr = Ipv4Addr::new(169, 254, 169, 254);
const METADATA_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254);

/// Classifies an address. This is the single place that decides what the
/// engine may connect to.
pub fn classify_ip(ip: IpAddr) -> AddressScope {
    match ip {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

fn classify_v4(ip: Ipv4Addr) -> AddressScope {
    let o = ip.octets();
    if ip == METADATA_V4 {
        return AddressScope::CloudMetadata;
    }
    if ip == Ipv4Addr::UNSPECIFIED {
        return AddressScope::Unspecified;
    }
    if ip == Ipv4Addr::BROADCAST {
        return AddressScope::Reserved;
    }
    if o[0] == 127 {
        return AddressScope::Loopback;
    }
    if o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168) {
        return AddressScope::Private;
    }
    if o[0] == 169 && o[1] == 254 {
        return AddressScope::LinkLocal;
    }
    if (224..=239).contains(&o[0]) {
        return AddressScope::Multicast;
    }
    if o[0] >= 240 {
        return AddressScope::Reserved;
    }
    if (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)
        || (o[0] == 100 && (64..=127).contains(&o[1]))
    {
        return AddressScope::Reserved;
    }
    if o[0] == 0 {
        return AddressScope::Reserved;
    }
    AddressScope::Public
}

fn classify_v6(ip: Ipv6Addr) -> AddressScope {
    if ip == METADATA_V6 {
        return AddressScope::CloudMetadata;
    }
    if ip == Ipv6Addr::LOCALHOST {
        return AddressScope::Loopback;
    }
    if ip == Ipv6Addr::UNSPECIFIED {
        return AddressScope::Unspecified;
    }
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return classify_v4(mapped);
    }
    let segments = ip.segments();
    let first = segments[0];
    if first & 0xfe00 == 0xfc00 {
        return AddressScope::Private;
    }
    if first & 0xffc0 == 0xfe80 {
        return AddressScope::LinkLocal;
    }
    if first & 0xff00 == 0xff00 {
        return AddressScope::Multicast;
    }
    // Documentation range and the deprecated IPv4-compatible space.
    if first == 0x2001 && segments[1] == 0x0db8 {
        return AddressScope::Reserved;
    }
    if first == 0 && segments[1] == 0 && segments[2] == 0 && segments[3] == 0 && segments[4] == 0 {
        return AddressScope::Reserved;
    }
    AddressScope::Public
}

/// The URL the engine will actually request, after scheme/userinfo checks.
#[derive(Debug, Clone)]
pub struct AcceptedUrl {
    pub url: Url,
    pub host: String,
    pub port: u16,
    /// `true` when the host is a literal IP address rather than a name.
    pub literal_ip: Option<IpAddr>,
}

/// Rejects anything that is not a plain `http`/`https` URL without credentials.
pub fn parse_url(raw: &str) -> EngineResult<AcceptedUrl> {
    let url =
        Url::parse(raw.trim()).map_err(|_| EngineError::url_rejected("URL could not be parsed"))?;

    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(EngineError::url_rejected(format!(
                "scheme {other:?} is not HTTP or HTTPS"
            )))
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(EngineError::url_rejected(
            "URL contains embedded credentials",
        ));
    }
    let Some(host) = url.host_str() else {
        return Err(EngineError::url_rejected("URL has no host"));
    };
    if host.is_empty() {
        return Err(EngineError::url_rejected("URL has an empty host"));
    }
    let port = url
        .port_or_known_default()
        .ok_or_else(|| EngineError::url_rejected("URL has no known port"))?;
    let literal_ip = host.parse::<IpAddr>().ok();
    Ok(AcceptedUrl {
        host: host.trim_matches(['[', ']']).to_string(),
        port,
        literal_ip,
        url,
    })
}

/// Decides whether an address may be connected to for `mode`.
///
/// Automatic capture never reaches a non-public address. A manual download may
/// only do so after the user enables the explicit advanced opt-in.
pub fn check_address(
    scope: AddressScope,
    mode: UrlMode,
    allow_private_manual: bool,
) -> EngineResult<()> {
    if scope.is_public() {
        return Ok(());
    }
    let allowed_manual = matches!(mode, UrlMode::Manual) && allow_private_manual;
    if allowed_manual {
        return Ok(());
    }
    Err(EngineError::new(
        ReasonCode::SsrfBlocked,
        format!("{} addresses are not allowed", scope.as_str()),
    ))
}

/// Validates a URL's literal address. Name resolution is a separate step
/// (`resolve_host`), because a name can resolve to a blocked address.
pub fn check_literal_address(
    accepted: &AcceptedUrl,
    mode: UrlMode,
    allow_private_manual: bool,
) -> EngineResult<()> {
    match accepted.literal_ip {
        Some(ip) => check_address(classify_ip(ip), mode, allow_private_manual),
        None => Ok(()),
    }
}

/// Resolves a host name to every address, so each one can be checked before a
/// connection is made (DNS-rebinding defence, PRD 10.1).
pub fn resolve_host(host: &str, port: u16) -> std::io::Result<Vec<IpAddr>> {
    use std::net::ToSocketAddrs;
    let addrs = (host, port).to_socket_addrs()?;
    let mut out: Vec<IpAddr> = addrs.map(|a| a.ip()).collect();
    out.sort();
    out.dedup();
    Ok(out)
}

/// Checks the resolved addresses of a validated URL.
pub fn check_resolved(
    accepted: &AcceptedUrl,
    addresses: &[IpAddr],
    mode: UrlMode,
    allow_private_manual: bool,
) -> EngineResult<()> {
    if addresses.is_empty() {
        return Err(EngineError::new(
            ReasonCode::NetworkOffline,
            "host did not resolve to any address",
        ));
    }
    if accepted.literal_ip.is_some() {
        // Re-checked so the caller can pass the literal address list safely.
        return check_literal_address(accepted, mode, allow_private_manual);
    }
    for ip in addresses {
        check_address(classify_ip(*ip), mode, allow_private_manual)?;
    }
    Ok(())
}

/// `true` when both URLs share scheme, host and port, i.e. the same origin.
pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str().map(str::to_ascii_lowercase) == b.host_str().map(str::to_ascii_lowercase)
        && a.port_or_known_default() == b.port_or_known_default()
}

/// URL safe to show in the UI and write to logs: no query, no fragment, no
/// user information.
pub fn sanitized_url(url: &Url) -> String {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    match url.port() {
        Some(port) => format!("{scheme}://{host}:{port}{}", url.path()),
        None => format!("{scheme}://{host}{}", url.path()),
    }
}

impl fmt::Display for AddressScope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn rejects_non_http_schemes() {
        for raw in [
            "ftp://example.com/a",
            "file:///c:/x",
            "blob:https://x/y",
            "data:text/plain,hi",
        ] {
            let err = parse_url(raw).unwrap_err();
            assert_eq!(err.code, ReasonCode::UrlRejected, "{raw}");
        }
    }

    #[test]
    fn rejects_embedded_credentials() {
        let err = parse_url("https://user:pass@example.com/a").unwrap_err();
        assert_eq!(err.code, ReasonCode::UrlRejected);
    }

    #[test]
    fn accepts_a_plain_https_url() {
        let accepted = parse_url("https://example.com/files/a.zip?token=1").unwrap();
        assert_eq!(accepted.host, "example.com");
        assert_eq!(accepted.port, 443);
        assert!(accepted.literal_ip.is_none());
    }

    #[test]
    fn classifies_address_scopes() {
        assert_eq!(classify_ip(ip("8.8.8.8")), AddressScope::Public);
        assert_eq!(classify_ip(ip("127.0.0.1")), AddressScope::Loopback);
        assert_eq!(classify_ip(ip("10.1.2.3")), AddressScope::Private);
        assert_eq!(classify_ip(ip("172.16.0.1")), AddressScope::Private);
        assert_eq!(classify_ip(ip("172.32.0.1")), AddressScope::Public);
        assert_eq!(classify_ip(ip("192.168.1.1")), AddressScope::Private);
        assert_eq!(classify_ip(ip("169.254.1.1")), AddressScope::LinkLocal);
        assert_eq!(
            classify_ip(ip("169.254.169.254")),
            AddressScope::CloudMetadata
        );
        assert_eq!(classify_ip(ip("0.0.0.0")), AddressScope::Unspecified);
        assert_eq!(classify_ip(ip("224.0.0.1")), AddressScope::Multicast);
        assert_eq!(classify_ip(ip("240.0.0.1")), AddressScope::Reserved);
        assert_eq!(classify_ip(ip("::1")), AddressScope::Loopback);
        assert_eq!(classify_ip(ip("::")), AddressScope::Unspecified);
        assert_eq!(classify_ip(ip("fd00::1")), AddressScope::Private);
        assert_eq!(classify_ip(ip("fe80::1")), AddressScope::LinkLocal);
        assert_eq!(classify_ip(ip("ff02::1")), AddressScope::Multicast);
        assert_eq!(
            classify_ip(ip("fd00:ec2::254")),
            AddressScope::CloudMetadata
        );
        assert_eq!(classify_ip(ip("::ffff:10.0.0.1")), AddressScope::Private);
        assert_eq!(classify_ip(ip("2606:4700::1111")), AddressScope::Public);
    }

    #[test]
    fn automatic_mode_blocks_private_and_metadata_hosts() {
        for raw in [
            "http://127.0.0.1:8080/file.bin",
            "http://localhost/file.bin",
            "http://[::1]:8080/file.bin",
            "http://192.168.0.10/file.bin",
            "http://169.254.169.254/latest/meta-data/",
            "http://0.0.0.0/file.bin",
        ] {
            let accepted = parse_url(raw).unwrap();
            let result = match accepted.literal_ip {
                Some(_) => check_literal_address(&accepted, UrlMode::Automatic, false),
                None => check_resolved(
                    &accepted,
                    &resolve_host(&accepted.host, accepted.port)
                        .unwrap_or_else(|_| vec![ip("127.0.0.1")]),
                    UrlMode::Automatic,
                    false,
                ),
            };
            let err = result.unwrap_err();
            assert_eq!(err.code, ReasonCode::SsrfBlocked, "{raw}");
        }
    }

    #[test]
    fn manual_mode_needs_the_explicit_opt_in_for_private_hosts() {
        let accepted = parse_url("http://192.168.0.10/file.bin").unwrap();
        assert!(check_literal_address(&accepted, UrlMode::Manual, false).is_err());
        assert!(check_literal_address(&accepted, UrlMode::Manual, true).is_ok());
    }

    #[test]
    fn automatic_mode_allows_a_public_address() {
        let accepted = parse_url("http://93.184.216.34/file.bin").unwrap();
        assert!(check_literal_address(&accepted, UrlMode::Automatic, false).is_ok());
    }

    #[test]
    fn blocks_a_name_that_resolves_to_loopback() {
        let accepted = parse_url("http://localhost:9/file.bin").unwrap();
        let addresses = resolve_host(&accepted.host, accepted.port).unwrap();
        assert!(addresses.iter().all(|ip| !classify_ip(*ip).is_public()));
        let err = check_resolved(&accepted, &addresses, UrlMode::Automatic, false).unwrap_err();
        assert_eq!(err.code, ReasonCode::SsrfBlocked);
    }

    #[test]
    fn compares_origins() {
        let a = Url::parse("https://example.com/a").unwrap();
        let b = Url::parse("https://example.com:443/b").unwrap();
        let c = Url::parse("https://cdn.example.com/b").unwrap();
        let d = Url::parse("http://example.com/b").unwrap();
        assert!(same_origin(&a, &b));
        assert!(!same_origin(&a, &c));
        assert!(!same_origin(&a, &d));
    }

    #[test]
    fn sanitizes_urls_for_display_and_logs() {
        let url = Url::parse("https://example.com/path/file.zip?sig=secret#frag").unwrap();
        let shown = sanitized_url(&url);
        assert_eq!(shown, "https://example.com/path/file.zip");
        assert!(!shown.contains("secret"));
    }
}
