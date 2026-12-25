//! Builds the router and binds the listener.

use std::io;
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::Path;
use std::sync::Arc;

use axum::Router;
use axum_server::tls_rustls::RustlsConfig;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::api::{self, AppState};
use crate::config::{RunnerKind, ServeConfig, TlsMode};
use crate::jobs::{JobStore, StoreOptions};
use crate::pacs::store::PacsStore;
use crate::runner::slurm::checks;
use crate::tools::{Layout, Tool};
use crate::{runner, tools, www};

/// A running server.
pub struct Running {
    /// The bound address.
    pub addr: SocketAddr,
    /// The job store (for tests and shutdown).
    pub store: Arc<JobStore>,
    /// Opt-in PACS gateway store (for tests and shutdown).
    pub pacs: Option<Arc<PacsStore>>,
    /// Summary of accepted plain-HTTP hosts, when running without HTTPS.
    pub host_summary: Option<String>,
    handle: JoinHandle<io::Result<()>>,
    shutdown: CancellationToken,
    _locks: crate::instance::Locks,
}

impl Running {
    /// Base URL of the API.
    pub fn base_url(&self, scheme: &str) -> String {
        format!("{scheme}://{}", self.addr)
    }

    /// Stops the listener and local runners' active jobs (a Slurm runner
    /// detaches); retains finished results.
    pub async fn shutdown(mut self) {
        self.shutdown.cancel();
        if let Some(pacs) = &self.pacs {
            pacs.shutdown();
        }
        self.store.shutdown().await;
        if tokio::time::timeout(std::time::Duration::from_secs(2), &mut self.handle)
            .await
            .is_err()
        {
            self.handle.abort();
        }
    }
}

/// Builds the complete application router.
pub fn app(
    config: Arc<ServeConfig>,
    store: Arc<JobStore>,
    tools: Vec<Arc<dyn Tool>>,
) -> io::Result<Router> {
    let (router, _) = app_with_pacs(config, store, tools)?;
    Ok(router)
}

/// Builds the complete application router and returns the opt-in [`PacsStore`].
pub fn app_with_pacs(
    config: Arc<ServeConfig>,
    store: Arc<JobStore>,
    tools: Vec<Arc<dyn Tool>>,
) -> io::Result<(Router, Option<Arc<PacsStore>>)> {
    let host_policy = crate::cors::HostPolicy::from_config(&config).map_err(io::Error::other)?;
    let (router, pacs, _sessions, _pairing_token) =
        app_with_pacs_and_sessions(config, store, tools, host_policy)?;
    Ok((router, pacs))
}

#[allow(clippy::type_complexity)]
fn app_with_pacs_and_sessions(
    config: Arc<ServeConfig>,
    store: Arc<JobStore>,
    tools: Vec<Arc<dyn Tool>>,
    host_policy: crate::cors::HostPolicy,
) -> io::Result<(
    Router,
    Option<Arc<PacsStore>>,
    Arc<crate::auth::Sessions>,
    Arc<std::sync::RwLock<String>>,
)> {
    let policy = crate::auth::SessionPolicy {
        single_owner: config.single_owner,
        idle: config.session_idle,
    };
    let sessions = Arc::new(crate::auth::Sessions::load(&config.data_dir, policy)?);
    let pairing_token = Arc::new(std::sync::RwLock::new(config.token.clone()));
    let pacs = match &config.pacs {
        Some(pacs_config) => Some(PacsStore::start(
            &config.data_dir,
            pacs_config.clone(),
            config.pacs_config_path.clone(),
            sessions.clone(),
            config.sweep_interval,
        )?),
        None => None,
    };
    let state = AppState {
        sessions: sessions.clone(),
        submissions: Arc::new(api::SubmissionLocks::default()),
        pairing_token: pairing_token.clone(),
        pair_failures: Arc::new(std::sync::Mutex::new(Vec::new())),
        config: config.clone(),
        store,
        tools: Arc::new(tools),
        pacs: pacs.clone(),
    };
    let www_router = match &config.www {
        Some(dir) => www::router(dir),
        None => www::placeholder_router(),
    };
    let router = Router::new()
        .nest("/api/v1", api::router(state))
        .merge(www_router)
        .layer(axum::middleware::from_fn_with_state(
            host_policy,
            crate::cors::check_host,
        ))
        .layer(axum::middleware::map_request(crate::api::unread::read_on))
        .layer(tower_http::trace::TraceLayer::new_for_http());
    Ok((router, pacs, sessions, pairing_token))
}

/// Creates the job store for a configuration, recovers it and starts it.
pub fn store(config: &ServeConfig, tools: Vec<Arc<dyn Tool>>) -> io::Result<Arc<JobStore>> {
    let runner = runner::build(config)?;
    let options = StoreOptions {
        simulated: config.runner == RunnerKind::Simulate,
        cpu: config.cpu,
        gpu: config.gpu.clone(),
        retain: config.retain,
        parallel: config.parallel,
        data_dir: config.data_dir.clone(),
        max_download_bytes: config.max_download_bytes,
        profiles: config.profiles.clone(),
    };
    let store = JobStore::new(runner, tools, options);
    store.recover()?;
    store.start(config.sweep_interval);
    Ok(store)
}

const SLURM_LOOPBACK_REFUSAL: &str =
    "--runner slurm listens on loopback only (--listen 127.0.0.1:<port>); reach it through an SSH tunnel";
const INSECURE_LOOPBACK_REFUSAL: &str =
    "--insecure-http listens on this computer only (--listen 127.0.0.1:<port>); reach it through an SSH tunnel, or use HTTPS";

fn loopback_refusal(config: &ServeConfig) -> Option<&'static str> {
    if config.runner == RunnerKind::Slurm {
        Some(SLURM_LOOPBACK_REFUSAL)
    } else if config.tls == TlsMode::Insecure {
        Some(INSECURE_LOOPBACK_REFUSAL)
    } else {
        None
    }
}

/// Refuses settings the protocol or one of the offered `tools` does not allow.
/// [`start`] and `doctor` share it.
pub fn validate(config: &ServeConfig, tools: &[Arc<dyn Tool>]) -> io::Result<()> {
    validate_inner(config, tools).map(|_| ())
}

fn validate_inner(config: &ServeConfig, tools: &[Arc<dyn Tool>]) -> io::Result<Vec<SocketAddr>> {
    let refuse = |message: &str| Err(io::Error::other(message.to_string()));
    let slurm = config.runner == RunnerKind::Slurm;
    if config.parallel != 1 && !matches!(config.runner, RunnerKind::Simulate | RunnerKind::Slurm) {
        return refuse(
            "production runners require --parallel 1 until per-job GPU allocation is supported",
        );
    }
    if !config.single_owner && !config.data_roots.is_empty() {
        return refuse("--data-root requires --single-owner");
    }
    if slurm && !config.single_owner {
        return refuse("--runner slurm requires --single-owner");
    }
    if slurm && config.slurm.is_none() {
        return refuse("--runner slurm requires --slurm-config");
    }
    let addrs = resolve_listen(config)?;
    if slurm {
        checks::paths(&config.data_dir, &config.data_roots).map_err(io::Error::other)?;
    }
    let mut ids: Vec<&str> = config
        .data_roots
        .iter()
        .map(|root| root.id.as_str())
        .collect();
    ids.sort_unstable();
    if ids.windows(2).any(|pair| pair[0] == pair[1]) {
        return refuse("data root ids must be unique");
    }
    for tool in tools {
        if let Layout::Project(project_tool) = tool.layout() {
            project_tool
                .check_profiles(&config.profiles)
                .map_err(|error| io::Error::other(format!("{}: {error}", tool.id())))?;
        }
    }
    Ok(addrs)
}

/// The address that `listen` names, also by a host name.
pub fn address(listen: &str) -> io::Result<SocketAddr> {
    let found = listen.to_socket_addrs().map(|mut found| found.next());
    match found {
        Ok(Some(address)) => Ok(address),
        Ok(None) => Err(format!("cannot listen on '{listen}': no address found")),
        Err(error) => Err(format!("cannot listen on '{listen}': {error}")),
    }
    .map_err(io::Error::other)
}

/// Loads the certificate the server would present.
pub async fn certificate(cert: &Path, key: &Path) -> io::Result<RustlsConfig> {
    RustlsConfig::from_pem_file(cert, key)
        .await
        .map_err(|error| {
            io::Error::other(format!(
                "cannot use certificate {}: {error}",
                cert.display()
            ))
        })
}

fn resolve_listen(config: &ServeConfig) -> io::Result<Vec<SocketAddr>> {
    resolve_listen_with(&config.listen, loopback_refusal(config), |listen| {
        listen.to_socket_addrs().map(Iterator::collect)
    })
}

fn resolve_listen_with<F>(
    listen: &str,
    loopback_refusal: Option<&str>,
    resolve: F,
) -> io::Result<Vec<SocketAddr>>
where
    F: FnOnce(&str) -> io::Result<Vec<SocketAddr>>,
{
    if let Ok(addr) = listen.parse::<SocketAddr>() {
        if let Some(refusal) = loopback_refusal {
            if !addr.ip().is_loopback() {
                return Err(io::Error::other(refusal.to_string()));
            }
        }
        return Ok(vec![addr]);
    }
    if let Some(refusal) = loopback_refusal {
        if let Some((host, port)) = split_host_port(listen) {
            if port.parse::<u16>().is_ok() && !is_loopback_name(host) {
                return Err(io::Error::other(refusal.to_string()));
            }
        }
    }
    let addrs = resolve(listen)
        .map_err(|error| io::Error::other(format!("cannot listen on '{listen}': {error}")))?;
    if addrs.is_empty() {
        return Err(io::Error::other(format!(
            "cannot listen on '{listen}': no address found"
        )));
    }
    if let Some(refusal) = loopback_refusal {
        if !addrs.iter().all(|addr| addr.ip().is_loopback()) {
            return Err(io::Error::other(format!(
                "cannot listen on '{listen}': resolved to a non-loopback address; {refusal}"
            )));
        }
    }
    Ok(addrs)
}

fn split_host_port(listen: &str) -> Option<(&str, &str)> {
    let (host, port) = listen.rsplit_once(':')?;
    if host.is_empty() {
        return None;
    }
    Some((host, port))
}

fn is_loopback_name(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
}

/// Binds the listener and starts serving the registered tools available to
/// this configuration. Self-signed certificates must be generated beforehand
/// (`TlsMode::Site` with the generated files).
pub async fn start(config: ServeConfig) -> io::Result<Running> {
    let tools = tools::available(&config, tools::registry());
    start_with_tools(config, tools).await
}

/// [`start`] with an explicit tool list.
pub async fn start_with_tools(
    config: ServeConfig,
    tools: Vec<Arc<dyn Tool>>,
) -> io::Result<Running> {
    let addrs = validate_inner(&config, &tools)?;
    let host_policy = crate::cors::HostPolicy::from_config(&config).map_err(io::Error::other)?;
    let host_summary = host_policy.summary();
    std::fs::create_dir_all(config.data_dir.join("jobs"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&config.data_dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let locks = crate::instance::acquire(&config.data_dir, config.runner == RunnerKind::Slurm)?;
    crate::pacs::operator::write_runtime_mode(&config.data_dir, config.single_owner)?;
    if let Some(settings) = &config.slurm {
        checks::startup(settings, &config.data_dir, &config.data_roots)
            .await
            .map_err(io::Error::other)?;
    }
    config.gpu.check().await;
    let config = Arc::new(config);
    let store = store(&config, tools.clone())?;
    let (app, pacs, sessions, pairing_token) =
        app_with_pacs_and_sessions(config.clone(), store.clone(), tools, host_policy)?;
    let shutdown = CancellationToken::new();
    if pacs.is_some() {
        crate::pacs::operator::start_listener(
            &config.data_dir,
            sessions,
            pacs.clone(),
            pairing_token,
            shutdown.clone(),
        )?;
    }

    let std_listener = std::net::TcpListener::bind(addrs.as_slice())?;
    std_listener.set_nonblocking(true)?;
    let addr = std_listener.local_addr()?;
    if loopback_refusal(&config).is_some() && !addr.ip().is_loopback() {
        return Err(io::Error::other(
            "refusing to listen on a non-loopback address",
        ));
    }

    let handle: JoinHandle<io::Result<()>> = match &config.tls {
        TlsMode::Insecure => {
            let listener = tokio::net::TcpListener::from_std(std_listener)?;
            let token = shutdown.clone();
            tokio::spawn(async move {
                axum::serve(listener, app)
                    .with_graceful_shutdown(async move { token.cancelled().await })
                    .await
            })
        }
        TlsMode::Site { cert, key } => {
            let tls = certificate(cert, key).await?;
            let server_handle = axum_server::Handle::new();
            let token = shutdown.clone();
            let stopper = server_handle.clone();
            tokio::spawn(async move {
                token.cancelled().await;
                stopper.graceful_shutdown(Some(std::time::Duration::from_secs(2)));
            });
            let server = axum_server::from_tcp_rustls(std_listener, tls)?;
            tokio::spawn(async move {
                server
                    .handle(server_handle)
                    .serve(app.into_make_service())
                    .await
            })
        }
        TlsMode::SelfSigned => {
            return Err(io::Error::other(
                "self-signed certificates must be generated before start",
            ));
        }
    };

    Ok(Running {
        addr,
        store,
        pacs,
        host_summary,
        handle,
        shutdown,
        _locks: locks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn localhost_resolving_to_non_loopback_is_refused_and_other_names_do_not_resolve() {
        let non_loopback: SocketAddr = "192.168.1.20:8765".parse().unwrap();
        let v4_loopback: SocketAddr = "127.0.0.1:8765".parse().unwrap();
        let v6_loopback: SocketAddr = "[::1]:8765".parse().unwrap();

        let err = resolve_listen_with("localhost:8765", Some(INSECURE_LOOPBACK_REFUSAL), |_| {
            Ok(vec![non_loopback])
        })
        .unwrap_err()
        .to_string();
        assert!(err.contains("non-loopback"), "{err}");
        assert!(err.contains("--insecure-http"), "{err}");

        let mixed_err =
            resolve_listen_with("localhost:8765", Some(INSECURE_LOOPBACK_REFUSAL), |_| {
                Ok(vec![v4_loopback, non_loopback])
            })
            .unwrap_err()
            .to_string();
        assert!(mixed_err.contains("non-loopback"), "{mixed_err}");

        let ok = resolve_listen_with("LOCALHOST:8765", Some(INSECURE_LOOPBACK_REFUSAL), |_| {
            Ok(vec![v4_loopback, v6_loopback])
        })
        .unwrap();
        assert_eq!(ok, vec![v4_loopback, v6_loopback]);

        // Any name other than localhost is refused before resolution runs.
        let mut resolved = false;
        let err = resolve_listen_with(
            "compute.example:8765",
            Some(INSECURE_LOOPBACK_REFUSAL),
            |_| {
                resolved = true;
                Ok(vec![v4_loopback])
            },
        )
        .unwrap_err()
        .to_string();
        assert!(!resolved, "non-localhost name should not be resolved");
        assert!(err.contains("--insecure-http"), "{err}");
    }

    #[test]
    fn validate_checks_loopback_for_insecure_http_and_allows_https_wildcard() {
        let mut config = ServeConfig::simulated(PathBuf::from("/nonexistent"), "token");
        for allowed in [
            "127.0.0.1:8765",
            "127.255.0.1:8765",
            "[::1]:8765",
            "localhost:8765",
        ] {
            config.listen = allowed.to_string();
            assert!(validate(&config, &[]).is_ok(), "{allowed} should pass");
        }
        for refused in [
            "0.0.0.0:8765",
            "[::]:8765",
            "192.168.1.20:8765",
            "[fd00::1]:8765",
            "host.local:8765",
        ] {
            config.listen = refused.to_string();
            let err = validate(&config, &[]).unwrap_err().to_string();
            assert!(err.contains("--insecure-http"), "{refused}: {err}");
        }

        // HTTPS keeps 0.0.0.0 and [::] allowed.
        config.tls = TlsMode::SelfSigned;
        for allowed in ["0.0.0.0:8765", "[::]:8765", "192.168.1.20:8765"] {
            config.listen = allowed.to_string();
            assert!(
                validate(&config, &[]).is_ok(),
                "HTTPS {allowed} should pass"
            );
        }
    }
}
