//! Host and CORS handling as specified by the protocol: over plain HTTP the
//! server checks the host name of every request; allowed origins get the full
//! CORS header set including `Access-Control-Allow-Private-Network`, while
//! others get no CORS headers at all.

use std::collections::BTreeSet;
use std::net::{Ipv4Addr, Ipv6Addr};

use axum::extract::{Request, State};
use axum::http::header::{
    HeaderName, HeaderValue, CACHE_CONTROL, CONTENT_TYPE, HOST, ORIGIN, VARY,
};
use axum::http::uri::Authority;
use axum::http::{Method, StatusCode, Version};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::config::{ServeConfig, TlsMode};
use crate::detect;

include!(concat!(env!("OUT_DIR"), "/builtin_origins.rs"));

/// Message returned when a plain-HTTP request names an unrecognised host.
pub const HOST_NOT_ALLOWED_MESSAGE: &str =
    "This server does not know the name in the address. Open it by IP address or localhost, use HTTPS, or start it with --allow-host <name>.";

/// Validates and normalizes one `--allow-host` value (a bare host name without
/// scheme, port, or path).
pub fn parse_allow_host(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.contains("://") {
        return Err(format!(
            "invalid --allow-host '{value}': omit the scheme and pass only the host name (for example compute.example.org)"
        ));
    }
    if trimmed.contains(['/', '?', '#']) {
        return Err(format!(
            "invalid --allow-host '{value}': omit any path and pass only the host name (for example compute.example.org)"
        ));
    }
    if trimmed.contains(':') {
        return Err(format!(
            "invalid --allow-host '{value}': omit the port and pass only the host name (IP addresses are already accepted)"
        ));
    }
    if is_ip_host(trimmed) {
        return Err(format!(
            "invalid --allow-host '{value}': IP addresses are already accepted; pass a host name"
        ));
    }
    normalize_dns_name(trimmed).ok_or_else(|| {
        format!("invalid --allow-host '{value}': expected a host name without scheme, port or path")
    })
}

/// Host policy checked on every request. Over plain HTTP (`enforce = true`)
/// the server accepts only IP addresses, `localhost` (and `.localhost`), the
/// computer's configured host name (plus its first label and `<first>.local`),
/// the `--listen` host, and hosts named by `--allow-host`. Over HTTPS
/// (`enforce = false`) only `Host`/`:authority` consistency is checked because
/// the certificate governs host names.
#[derive(Debug, Clone)]
pub struct HostPolicy {
    enforce: bool,
    scheme: &'static str,
    allowed_names: BTreeSet<String>,
}

impl HostPolicy {
    /// Builds and validates the host policy for a server configuration.
    /// Derives enforcement from `config.tls` and skips OS host-name lookup
    /// when running over HTTPS.
    pub fn from_config(config: &ServeConfig) -> Result<HostPolicy, String> {
        let enforce = config.tls == TlsMode::Insecure;
        let hostname = enforce.then(detect::hostname).flatten();
        HostPolicy::new(
            enforce,
            config.scheme(),
            hostname.as_deref(),
            Some(&config.listen),
            &config.allow_hosts,
        )
    }

    /// Builds and validates a host policy from explicit inputs.
    pub fn new(
        enforce: bool,
        scheme: &'static str,
        hostname: Option<&str>,
        listen: Option<&str>,
        allow_hosts: &[String],
    ) -> Result<HostPolicy, String> {
        let parsed_allow_hosts: Vec<String> = allow_hosts
            .iter()
            .map(|host| parse_allow_host(host))
            .collect::<Result<_, _>>()?;
        let mut allowed_names = BTreeSet::new();
        if !enforce {
            return Ok(HostPolicy {
                enforce,
                scheme,
                allowed_names,
            });
        }
        let mut insert_dns = |name: String| {
            if name != "localhost" && !name.ends_with(".localhost") {
                allowed_names.insert(name);
            }
        };
        if let Some(full) = hostname.and_then(normalize_dns_name) {
            if let Some(short) = full.split('.').next().filter(|label| !label.is_empty()) {
                insert_dns(short.to_string());
                insert_dns(format!("{short}.local"));
            }
            insert_dns(full);
        }
        if let Some(host) = listen.and_then(authority_dns_host) {
            insert_dns(host);
        }
        for name in parsed_allow_hosts {
            insert_dns(name);
        }
        Ok(HostPolicy {
            enforce,
            scheme,
            allowed_names,
        })
    }

    /// Whether `host` (the host part of an authority, without port) is
    /// accepted by this policy.
    pub fn allows_host(&self, host: &str) -> bool {
        if !self.enforce {
            return true;
        }
        if is_ip_host(host) {
            return true;
        }
        let Some(name) = normalize_dns_name(host) else {
            return false;
        };
        if name == "localhost" || name.ends_with(".localhost") {
            return true;
        }
        self.allowed_names.contains(&name)
    }

    /// Short human-readable summary of accepted hosts when enforcing plain-HTTP
    /// host checks, or `None` over HTTPS.
    pub fn summary(&self) -> Option<String> {
        if !self.enforce {
            return None;
        }
        let mut items = vec!["IP addresses".to_string(), "localhost".to_string()];
        items.extend(self.allowed_names.iter().cloned());
        Some(items.join(", "))
    }
}

/// Whether `host` is a strict IPv4 literal or bracketed IPv6 literal.
fn is_ip_host(host: &str) -> bool {
    if let Some(v6) = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
    {
        v6.parse::<Ipv6Addr>().is_ok()
    } else {
        host.parse::<Ipv4Addr>().is_ok()
    }
}

/// Normalizes a DNS host name: lowercase ASCII with at most one trailing dot
/// removed. Rejects IP literals, empty names, empty labels (e.g. `.localhost`,
/// `a..b`, `localhost..`), trailing-dot IPv4 forms (`127.0.0.1.`), and
/// non-hostname characters.
fn normalize_dns_name(host: &str) -> Option<String> {
    if is_ip_host(host) {
        return None;
    }
    let lower = host.trim().to_ascii_lowercase();
    let stripped = lower.strip_suffix('.').unwrap_or(&lower);
    if stripped.is_empty() {
        return None;
    }
    if !stripped.split('.').all(|label| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }) {
        return None;
    }
    if stripped.parse::<Ipv4Addr>().is_ok() {
        return None;
    }
    Some(stripped.to_string())
}

/// Extracts a DNS host name from a `host[:port]` authority (e.g. `--listen`).
fn authority_dns_host(value: &str) -> Option<String> {
    let parsed = parse_authority(value.trim(), "http")?;
    normalize_dns_name(&parsed.host)
}

/// Origin policy.
#[derive(Debug, Clone)]
pub struct CorsPolicy {
    /// Additional origins from `--allow-origin`.
    pub extra: Vec<String>,
    /// When true, built-in Neurodesk and loopback origins are NOT automatically
    /// admitted; only `--allow-origin` entries and the server's own origin are allowed.
    pub strict_origins: bool,
    /// Scheme of this server, used to compute its own origin.
    pub scheme: &'static str,
}

impl CorsPolicy {
    /// Whether `origin` may call the API. `host` is the host the request
    /// addressed, so that the server's own origin is allowed.
    pub fn allows(&self, origin: &str, host: Option<&str>) -> bool {
        let own = host.and_then(|value| normal_host(value, self.scheme));
        self.allows_normal_host(origin, own.as_deref())
    }

    fn allows_normal_host(&self, origin: &str, own_host: Option<&str>) -> bool {
        let origin_lower = origin.to_ascii_lowercase();
        if !self.strict_origins && BUILTIN_ORIGINS.contains(&origin_lower.as_str()) {
            return true;
        }
        if self
            .extra
            .iter()
            .any(|allowed| allowed.trim_end_matches('/').eq_ignore_ascii_case(origin))
        {
            return true;
        }
        let same_scheme = origin_lower
            .strip_prefix(self.scheme)
            .and_then(|rest| rest.strip_prefix("://"));
        if let (Some(origin_host), Some(own)) = (same_scheme, own_host) {
            if normal_host(origin_host, self.scheme).as_deref() == Some(own) {
                return true;
            }
        }
        !self.strict_origins && is_loopback_origin(&origin_lower)
    }
}

/// `http(s)://localhost[:port]` and `http(s)://127.0.0.1[:port]`.
pub fn is_loopback_origin(origin: &str) -> bool {
    let Some(rest) = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
    else {
        return false;
    };
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (rest, None),
    };
    if host != "localhost" && host != "127.0.0.1" {
        return false;
    }
    match port {
        None => true,
        Some(port) => !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()),
    }
}

/// Parsed request authority: `normal` is lowercase `host[:port]` without the
/// scheme's default port, and `host` is the lowercase host component alone.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedHost {
    normal: String,
    host: String,
}

/// Request host parsed once by [`check_host`] and reused by [`cors`].
#[derive(Debug, Clone)]
struct CachedHost(Option<String>);

struct ParsedRequestHost {
    host: Option<ParsedHost>,
    has_host_header: bool,
}

fn parse_authority(value: &str, scheme: &str) -> Option<ParsedHost> {
    let authority: Authority = value.parse().ok()?;
    // What follows the host; also refuses `user@host`, signs (`+80`), and empty ports.
    let port = match authority.as_str().strip_prefix(authority.host())? {
        "" => None,
        rest => {
            let port = rest.strip_prefix(':')?;
            if port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            Some(port.parse::<u16>().ok()?)
        }
    };
    let host = authority.host().to_ascii_lowercase();
    // Refuse empty hosts (e.g. `:8765`) and IPv6 literals with zone identifiers.
    if host.is_empty() || (host.starts_with('[') && !is_ip_host(&host)) {
        return None;
    }
    let default = if scheme == "https" { 443 } else { 80 };
    let normal = match port.filter(|port| *port != default) {
        Some(port) => format!("{host}:{port}"),
        None => host.clone(),
    };
    Some(ParsedHost { normal, host })
}

/// `host[:port]` as compared: lower case, without the default port of
/// `scheme`. `None` when it is malformed.
fn normal_host(value: &str, scheme: &str) -> Option<String> {
    parse_authority(value, scheme).map(|parsed| parsed.normal)
}

/// The one host the request names. HTTP/1.1 names it in `Host`; HTTP/2, which
/// browsers use over TLS, sends `:authority` instead, which arrives in the
/// request's URI like the host of an absolute HTTP/1.1 target. An error when
/// `Host` is repeated or malformed, or names another host than the URI.
fn request_host(request: &Request, scheme: &str) -> Result<ParsedRequestHost, StatusCode> {
    let mut hosts = Vec::new();
    for value in request.headers().get_all(HOST) {
        hosts.push(value.to_str().map_err(|_| StatusCode::BAD_REQUEST)?);
    }
    if hosts.len() > 1 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let has_host_header = !hosts.is_empty();
    hosts.extend(request.uri().authority().map(Authority::as_str));
    let mut named: Option<ParsedHost> = None;
    for host in hosts {
        let parsed = parse_authority(host, scheme).ok_or(StatusCode::BAD_REQUEST)?;
        if named
            .replace(parsed.clone())
            .is_some_and(|other| other.normal != parsed.normal)
        {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    Ok(ParsedRequestHost {
        host: named,
        has_host_header,
    })
}

fn host_rejection(
    request: &Request,
    status: StatusCode,
    code: &'static str,
    message: &str,
) -> Response {
    let path = request.uri().path();
    let is_api = path == "/api/v1" || path.starts_with("/api/v1/");
    let mut response = if is_api {
        (
            status,
            Json(json!({ "error": { "code": code, "message": message } })),
        )
            .into_response()
    } else {
        (
            status,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            format!("{message}\n"),
        )
            .into_response()
    };
    let headers = response.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// Outer middleware applied to every route (`/api/v1/*`, static pages, `/`).
/// Validates `Host`/`:authority` consistency on all requests, checks the host
/// name on plain-HTTP requests before CORS or any route handler runs, and
/// caches the parsed host for [`cors`].
pub async fn check_host(
    State(policy): State<HostPolicy>,
    mut request: Request,
    next: Next,
) -> Response {
    let parsed = match request_host(&request, policy.scheme) {
        Ok(parsed) => parsed,
        Err(status) => {
            return host_rejection(
                &request,
                status,
                "invalid-host",
                "Invalid or conflicting Host header.",
            );
        }
    };
    if policy.enforce {
        if request.version() != Version::HTTP_2 && !parsed.has_host_header {
            return host_rejection(
                &request,
                StatusCode::BAD_REQUEST,
                "invalid-host",
                "Host header is required.",
            );
        }
        let Some(named) = &parsed.host else {
            return host_rejection(
                &request,
                StatusCode::BAD_REQUEST,
                "invalid-host",
                "Host header is required.",
            );
        };
        if !policy.allows_host(&named.host) {
            return host_rejection(
                &request,
                StatusCode::MISDIRECTED_REQUEST,
                "host-not-allowed",
                HOST_NOT_ALLOWED_MESSAGE,
            );
        }
    }
    request
        .extensions_mut()
        .insert(CachedHost(parsed.host.map(|value| value.normal)));
    next.run(request).await
}

/// Middleware that answers preflights and decorates responses.
/// Reads the request host stored by [`check_host`].
pub async fn cors(State(policy): State<CorsPolicy>, request: Request, next: Next) -> Response {
    let origin = request
        .headers()
        .get(ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let host = request
        .extensions()
        .get::<CachedHost>()
        .and_then(|cached| cached.0.as_deref());
    let allowed = origin
        .as_deref()
        .map(|origin| policy.allows_normal_host(origin, host));

    if request.method() == Method::OPTIONS && origin.is_some() {
        let mut response = StatusCode::NO_CONTENT.into_response();
        if allowed == Some(true) {
            let headers = response.headers_mut();
            if let Some(origin) = origin
                .as_deref()
                .and_then(|value| HeaderValue::from_str(value).ok())
            {
                headers.insert("access-control-allow-origin", origin);
            }
            headers.insert(
                "access-control-allow-headers",
                HeaderValue::from_static("Authorization, Content-Type, Idempotency-Key"),
            );
            headers.insert(
                "access-control-allow-methods",
                HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
            );
            headers.insert(
                "access-control-allow-private-network",
                HeaderValue::from_static("true"),
            );
            headers.insert("access-control-max-age", HeaderValue::from_static("600"));
            headers.insert(VARY, HeaderValue::from_static("Origin"));
        }
        return response;
    }

    if allowed == Some(false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(request).await;
    // Every response varies by origin, whether or not CORS headers follow.
    response
        .headers_mut()
        .insert(VARY, HeaderValue::from_static("Origin"));
    if allowed == Some(true) {
        if let Some(origin) = origin
            .as_deref()
            .and_then(|value| HeaderValue::from_str(value).ok())
        {
            let headers = response.headers_mut();
            headers.insert("access-control-allow-origin", origin);
            headers.insert(
                "access-control-expose-headers",
                HeaderValue::from_static("Content-Disposition, Content-Length"),
            );
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_policy() {
        let policy = CorsPolicy {
            extra: vec!["https://mirror.example".to_string()],
            strict_origins: false,
            scheme: "http",
        };
        assert!(policy.allows("https://webapps.neurodesk.org", None));
        assert!(policy.allows("https://neurodesk.github.io", None));
        for origin in [
            "https://mskapps.sciget.org",
            "https://microscopyapps.sciget.org",
            "https://preclinicalapps.sciget.org",
            "https://dermatologyapps.sciget.org",
            "https://dentalapps.sciget.org",
            "https://genomicsapps.sciget.org",
            "https://datascienceapps.sciget.org",
            "https://omopapps.sciget.org",
        ] {
            assert!(
                policy.allows(origin, None),
                "expected built-in catalogue origin {origin} to be allowed"
            );
            assert!(
                !policy.allows(&origin.replace("https://", "http://"), None),
                "HTTP downgrade of {origin} must be refused"
            );
        }
        assert!(policy.allows("https://mirror.example", None));
        assert!(policy.allows("http://localhost:5173", None));
        assert!(policy.allows("http://127.0.0.1", None));
        assert!(policy.allows("http://192.168.1.5:8765", Some("192.168.1.5:8765")));
        assert!(!policy.allows("https://192.168.1.5:8765", Some("192.168.1.5:8765")));
        assert!(!policy.allows("https://evil.example", None));
        assert!(!policy.allows("http://localhost.evil.example", None));
        assert!(!policy.allows("http://localhost:abc", None));

        let strict = CorsPolicy {
            extra: vec!["https://pacs-apps.hospital.example".to_string()],
            strict_origins: true,
            scheme: "https",
        };
        assert!(strict.allows("https://pacs-apps.hospital.example", None));
        assert!(strict.allows(
            "https://gw.hospital.example:8765",
            Some("gw.hospital.example:8765")
        ));
        assert!(!strict.allows("https://webapps.neurodesk.org", None));
        assert!(!strict.allows("https://microscopyapps.sciget.org", None));
        assert!(!strict.allows("https://mskapps.sciget.org", None));
        assert!(!strict.allows("https://neurodesk.github.io", None));
        assert!(!strict.allows("http://localhost:5173", None));
        assert!(!strict.allows("http://127.0.0.1:8080", None));
    }

    #[test]
    fn the_own_origin_ignores_the_default_port_and_only_that() {
        let https = CorsPolicy {
            extra: Vec::new(),
            strict_origins: true,
            scheme: "https",
        };
        for (origin, host) in [
            ("https://lab.example", "lab.example:443"),
            ("https://lab.example", "LAB.example"),
            ("https://lab.example:443", "lab.example"),
            ("https://[fd00::1]:8765", "[fd00::1]:8765"),
        ] {
            assert!(https.allows(origin, Some(host)), "{origin} {host}");
        }
        for (origin, host) in [
            ("https://lab.example", "lab.example:80"),
            ("https://lab.example", "lab.example:8765"),
            ("http://lab.example", "lab.example"),
            ("https://lab.example", "user@lab.example"),
            ("https://lab.example", "lab.example:x"),
            ("null", "null"),
        ] {
            assert!(!https.allows(origin, Some(host)), "{origin} {host}");
        }
    }

    #[test]
    fn a_request_names_one_host() {
        let host = |uri: &str, hosts: &[&str]| {
            let mut request = Request::builder().uri(uri);
            for host in hosts {
                request = request.header(HOST, *host);
            }
            request_host(&request.body(Default::default()).unwrap(), "https")
                .map(|parsed| parsed.host.map(|value| value.normal))
        };
        let own = Ok(Some("lab.example".to_string()));
        assert_eq!(host("/", &["Lab.example:443"]), own);
        assert_eq!(host("https://lab.example/", &[]), own);
        assert_eq!(host("https://lab.example/", &["lab.example:443"]), own);
        assert_eq!(host("/", &[]), Ok(None));
        for (uri, hosts) in [
            ("https://lab.example/", &["other.example"][..]),
            ("https://lab.example/", &["lab.example:8765"]),
            ("/", &["lab.example", "other.example"]),
            ("/", &["lab.example", "lab.example"]),
            ("/", &["lab.example:port"]),
            ("/", &["lab.example:+80"]),
            ("/", &["lab.example:-80"]),
            ("/", &["lab.example:"]),
            ("/", &[":8765"]),
            ("/", &["[fe80::1%25eth0]:8765"]),
            ("/", &["[fe80::1%eth0]:8765"]),
            ("/", &["lab.example/path"]),
            ("/", &[""]),
        ] {
            assert_eq!(host(uri, hosts), Err(StatusCode::BAD_REQUEST), "{hosts:?}");
        }
    }

    #[test]
    fn allow_host_validation() {
        assert_eq!(
            parse_allow_host("Compute.Example.Org.").as_deref(),
            Ok("compute.example.org")
        );
        assert_eq!(parse_allow_host("gpu_node").as_deref(), Ok("gpu_node"));
        for (bad, expected) in [
            ("https://compute.example.org", "scheme"),
            ("http://compute.example.org", "scheme"),
            ("compute.example.org:8765", "port"),
            ("[::1]", "port"),
            ("compute.example.org/api", "path"),
            ("compute.example.org?x=1", "path"),
            ("192.168.1.5", "IP addresses"),
            ("user@compute.example.org", "host name"),
            ("", "host name"),
        ] {
            let err = parse_allow_host(bad).unwrap_err();
            assert!(err.contains(expected), "{bad} -> {err}");
        }
    }

    #[test]
    fn plain_http_host_policy() {
        assert!(HostPolicy::new(
            true,
            "http",
            None,
            None,
            &["https://proxy.example".to_string()]
        )
        .is_err());
        let policy = HostPolicy::new(
            true,
            "http",
            Some("GPU-BOX.lab.example."),
            Some("compute-listen.internal:8765"),
            &[
                "proxy.example".to_string(),
                "vpn-alias.example.".to_string(),
            ],
        )
        .unwrap();
        for allowed in [
            "127.0.0.1",
            "192.168.1.5",
            "100.64.0.1",
            "[::1]",
            "[fd00::1]",
            "[2001:db8::1]",
            "[FE80::1]",
            "localhost",
            "LOCALHOST",
            "localhost.",
            "LOCALHOST.",
            "app.localhost",
            "a.b.localhost",
            "APP.LOCALHOST.",
            "gpu-box",
            "GPU-BOX",
            "gpu-box.",
            "gpu-box.local",
            "GPU-BOX.LOCAL.",
            "gpu-box.lab.example",
            "compute-listen.internal",
            "COMPUTE-LISTEN.INTERNAL.",
            "proxy.example",
            "PROXY.EXAMPLE.",
            "vpn-alias.example",
        ] {
            assert!(policy.allows_host(allowed), "expected {allowed} to pass");
        }
        for refused in [
            "other.example",
            "OTHER.EXAMPLE.",
            "localhost.other.example",
            "notlocalhost",
            "gpu-box.other.example",
            "127.0.0.1.other.example",
            "webapps.neurodesk.org",
            "neurodesk.github.io",
            ".localhost",
            "..localhost",
            "localhost..",
            "a..localhost",
            "127.0.0.1.",
            "127.1",
            "0x7f000001",
            "::1",
            "",
        ] {
            assert!(!policy.allows_host(refused), "expected {refused} to fail");
        }
        let summary = policy.summary().unwrap();
        assert!(
            summary.starts_with("IP addresses, localhost, "),
            "{summary}"
        );
        assert!(summary.contains("gpu-box.local"), "{summary}");
        assert!(summary.contains("proxy.example"), "{summary}");

        let https =
            HostPolicy::new(false, "https", Some("gpu-box"), Some("0.0.0.0:8765"), &[]).unwrap();
        assert_eq!(https.summary(), None);
        assert!(https.allows_host("cert-alias.example"));
        assert!(https.allows_host("other.example"));
    }
}
