//! CORS handling as specified by the protocol: allowed origins get the full
//! header set including `Access-Control-Allow-Private-Network`; others get no
//! CORS headers at all.

use axum::extract::{Request, State};
use axum::http::header::{HeaderValue, HOST, ORIGIN, VARY};
use axum::http::uri::Authority;
use axum::http::{Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

/// Origins that are always allowed.
pub const BUILTIN_ORIGINS: &[&str] = &[
    "https://webapps.neurodesk.org",
    "https://neurodesk.github.io",
];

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
        if let (Some(origin_host), Some(host)) = (same_scheme, host) {
            let own = normal_host(host, self.scheme);
            if own.is_some() && own == normal_host(origin_host, self.scheme) {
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

/// `host[:port]` as compared: lower case, without the default port of
/// `scheme`. `None` when it is malformed.
fn normal_host(value: &str, scheme: &str) -> Option<String> {
    let authority: Authority = value.parse().ok()?;
    // What follows the host; also refuses `user@host`.
    let port = match authority.as_str().strip_prefix(authority.host())? {
        "" => None,
        port => Some(port.strip_prefix(':')?.parse::<u16>().ok()?),
    };
    let host = authority.host().to_ascii_lowercase();
    let default = if scheme == "https" { 443 } else { 80 };
    Some(match port.filter(|port| *port != default) {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

/// The one host the request names. HTTP/1.1 names it in `Host`; HTTP/2, which
/// browsers use over TLS, sends `:authority` instead, which arrives in the
/// request's URI like the host of an absolute HTTP/1.1 target. An error when
/// `Host` is repeated or malformed, or names another host than the URI.
fn request_host(request: &Request, scheme: &str) -> Result<Option<String>, StatusCode> {
    let mut hosts = Vec::new();
    for value in request.headers().get_all(HOST) {
        hosts.push(value.to_str().map_err(|_| StatusCode::BAD_REQUEST)?);
    }
    if hosts.len() > 1 {
        return Err(StatusCode::BAD_REQUEST);
    }
    hosts.extend(request.uri().authority().map(Authority::as_str));
    let mut named = None;
    for host in hosts {
        let host = normal_host(host, scheme).ok_or(StatusCode::BAD_REQUEST)?;
        if named
            .replace(host.clone())
            .is_some_and(|other| other != host)
        {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    Ok(named)
}

/// Middleware that answers preflights and decorates responses.
pub async fn cors(State(policy): State<CorsPolicy>, request: Request, next: Next) -> Response {
    let origin = request
        .headers()
        .get(ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let host = match request_host(&request, policy.scheme) {
        Ok(host) => host,
        Err(status) => return status.into_response(),
    };
    let allowed = origin
        .as_deref()
        .map(|origin| policy.allows(origin, host.as_deref()));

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
        };
        let own = Ok(Some("lab.example".to_string()));
        assert_eq!(host("/", &["Lab.example:443"]), own);
        assert_eq!(host("https://lab.example/", &[]), own);
        assert_eq!(host("https://lab.example/", &["lab.example:443"]), own);
        assert_eq!(host("/", &[]), Ok(None));
        for (uri, hosts) in [
            ("https://lab.example/", &["evil.example"][..]),
            ("https://lab.example/", &["lab.example:8765"]),
            ("/", &["lab.example", "evil.example"]),
            ("/", &["lab.example", "lab.example"]),
            ("/", &["lab.example:port"]),
            ("/", &["lab.example/path"]),
            ("/", &[""]),
        ] {
            assert_eq!(host(uri, hosts), Err(StatusCode::BAD_REQUEST), "{hosts:?}");
        }
    }
}
