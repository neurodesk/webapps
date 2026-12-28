//! Command-line entry point of `neurodesk-compute`.

use std::net::IpAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use clap::{Args, Parser, Subcommand};
use compute_server::config::{RunnerKind, ServeConfig, StartupWarning, TlsMode};
use compute_server::gpu::{Gpu, GpuInfo, GpuState};
use compute_server::profiles::Profiles;
use compute_server::roots::DataRoot;
use compute_server::runner::apptainer::{self, Start};
use compute_server::runner::slurm::{probe, SlurmConfig, SlurmSettings, SlurmTimings};
use compute_server::{
    detect, doctor, instance, server, tls, tools, www, NESVOR_DOCKER_IMAGE, NESVOR_SIMG_NAME,
};
use rand::RngCore;

/// Token-protected compute server for Neurodesk webapps.
#[derive(Debug, Parser)]
#[command(name = "neurodesk-compute", version, about)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
    #[command(flatten)]
    serve: ServeArgs,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Start the server (the default when no subcommand is given).
    Serve(ServeArgs),
    /// Check the host and report which tools can run here; print the URLs.
    ///
    /// Exits with 0 when at least one tool is ready and with 1 when none is,
    /// when no runner is usable, or when serve would refuse these flags.
    Doctor(ServeArgs),
    /// Fetch the pinned NeSVoR image for the selected runner.
    Pull(ServeArgs),
    /// Remove a stale instance lock after confirming its server is stopped.
    Unlock(UnlockArgs),
    /// Submit a probe job that checks a profile's compute nodes.
    CheckSlurm(CheckSlurmArgs),
    /// Download a pinned example dataset to serve as a data root.
    FetchExample(FetchExampleArgs),
    /// Download the pinned Apptainer image a Slurm-run tool needs (relion).
    FetchImage(FetchExampleArgs),
    /// Set up and start Cryo-EM on this Slurm cluster in one step.
    CryoEm(CryoEmArgs),
    /// Operator console commands for the paired PACS gateway.
    Pacs(PacsArgs),
}

#[derive(Debug, Clone, Args)]
struct PacsArgs {
    #[command(subcommand)]
    action: PacsAction,
}

#[derive(Debug, Clone, Subcommand)]
enum PacsAction {
    /// Grant an isolated paired owner access to a configured PACS node.
    Grant {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
        #[arg(long)]
        owner: String,
        #[arg(long)]
        principal: String,
        #[arg(long)]
        node: String,
        #[arg(long, value_delimiter = ',')]
        operations: Vec<String>,
        #[arg(long, value_delimiter = ',')]
        output_families: Vec<String>,
        #[arg(long)]
        allow_all_studies: bool,
        #[arg(long = "patient-id")]
        patient_ids: Vec<String>,
        #[arg(long = "study-uid")]
        study_uids: Vec<String>,
        #[arg(long = "modality")]
        modalities: Vec<String>,
        #[arg(long, default_value = "operator")]
        granted_by: String,
    },
    /// Revoke an owner's credentials, withdraw grants and schedule staged cleanup.
    RevokeOwner {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
        #[arg(long)]
        owner: String,
        #[arg(long, default_value = "operator")]
        operator: String,
    },
    /// Rotate <data-dir>/token independently without revoking active clients.
    RotatePairingCode {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        code: Option<String>,
    },
    /// List PACS transfers (including paused/orphaned/unknown deliveries).
    ListTransfers {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
    },
    /// Record an immutable profile-revision authorization and resume a paused delivery.
    AuthorizeRevision {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
        #[arg(long)]
        transfer_id: String,
        #[arg(long)]
        operator: String,
        #[arg(long)]
        reviewed_destination: String,
    },
    /// Record operator evidence for a delivery slot and recompute its outcome.
    RecordSlotEvidence {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
        #[arg(long)]
        transfer_id: String,
        #[arg(long)]
        slot: usize,
        #[arg(long)]
        status: String,
        #[arg(long)]
        operator: String,
        #[arg(long)]
        note: String,
    },
    /// Record clinical viewer confirmation evidence for a delivery transfer.
    RecordViewerConfirmation {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
        #[arg(long)]
        transfer_id: String,
        #[arg(long)]
        operator: String,
        #[arg(long)]
        viewer_product: String,
        #[arg(long)]
        viewer_version: String,
        #[arg(long)]
        patient_verified: bool,
        #[arg(long)]
        study_verified: bool,
        #[arg(long)]
        geometry_verified: bool,
        #[arg(long)]
        units_verified: bool,
        #[arg(long, default_value = "")]
        notes: String,
    },
    /// List protected delivery records retained after expiry or revocation.
    ListProtected {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
    },
    /// Record operator remediation status on a protected delivery record.
    ResolveProtected {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        pacs_config: PathBuf,
        #[arg(long)]
        record_id: String,
        #[arg(long)]
        operator: String,
        #[arg(long)]
        status: String,
    },
}

/// Flags of `cryo-em`.
#[derive(Debug, Clone, Args)]
struct CryoEmArgs {
    /// Directory for the RELION image, the tutorial, slurm.json, projects and the
    /// pairing code; every compute node must read and write it (default: platform data dir).
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Loopback port the server listens on (another user of this host needs another).
    #[arg(long, default_value_t = 8765, value_parser = clap::value_parser!(u16).range(1..))]
    port: u16,
    /// Partition of the GPU steps (default: the first partition with GPUs).
    #[arg(long)]
    gpu_partition: Option<String>,
    /// Partition of the CPU steps (default: the cluster's default partition).
    #[arg(long)]
    cpu_partition: Option<String>,
    /// Slurm account of every job (default: your default account).
    #[arg(long)]
    account: Option<String>,
    /// Read-only data root for your own movies, id=/path (repeatable).
    #[arg(long = "data-root")]
    data_root: Vec<String>,
    /// Additional origin allowed by CORS (repeatable), e.g. https://microscopyapps.sciget.org.
    #[arg(long = "allow-origin")]
    allow_origin: Vec<String>,
    /// Start without the compute-node check that runs after slurm.json changes.
    #[arg(long)]
    skip_check: bool,
}

/// Parses `serve` flags on their own, for `cryo-em`.
#[derive(Debug, Parser)]
struct ServeOnly {
    #[command(flatten)]
    serve: ServeArgs,
}

/// Flags of `fetch-example`.
#[derive(Debug, Clone, Args)]
struct FetchExampleArgs {
    /// Example (relion-tutorial) or image (relion) to download.
    name: String,
    /// Directory that receives <name>/ (for an example, serve it with --data-root examples=<dest>).
    #[arg(long)]
    dest: PathBuf,
}

/// Flags of `unlock`.
#[derive(Debug, Clone, Args)]
struct UnlockArgs {
    /// Data directory of the stopped server (default: platform data dir).
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

/// Flags of `check-slurm`.
#[derive(Debug, Clone, Args)]
struct CheckSlurmArgs {
    /// Slurm runner configuration (JSON).
    #[arg(long)]
    slurm_config: PathBuf,
    /// Profile whose nodes are checked.
    #[arg(long)]
    profile: String,
    /// Read-only data root, id=/path (repeatable).
    #[arg(long = "data-root")]
    data_root: Vec<String>,
    /// Data directory whose projects directory jobs write (default: platform data dir).
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// How long to wait for the probe job, queue time included.
    #[arg(long, default_value = "1h")]
    timeout: String,
}

const DEFAULT_LISTEN_HTTPS: &str = "0.0.0.0:8765";
const DEFAULT_LISTEN_INSECURE: &str = "127.0.0.1:8765";

/// Flags of `serve` (also accepted by `doctor` and `pull`).
#[derive(Debug, Clone, Args)]
struct ServeArgs {
    /// Socket address to listen on (default: 0.0.0.0:8765 with HTTPS, 127.0.0.1:8765 with --insecure-http).
    #[arg(long)]
    listen: Option<String>,
    /// Pairing code (default: read or generate <data-dir>/token).
    #[arg(long, env = "NEURODESK_COMPUTE_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Directory for jobs, token and TLS material (default: platform data dir).
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Runner: docker, apptainer, native or simulate (default: auto-detect).
    #[arg(long)]
    runner: Option<String>,
    /// Docker image reference or path to the apptainer .simg file.
    #[arg(long)]
    image: Option<String>,
    /// Run every tool on the CPU (no GPU passthrough); NeSVoR then takes about a day.
    #[arg(long)]
    cpu: bool,
    /// Number of jobs that run at the same time.
    #[arg(long, default_value_t = 1)]
    parallel: usize,
    /// How long finished jobs are kept (e.g. 1h, 30m).
    #[arg(long, default_value = "1h")]
    retain: String,
    /// Additional origin allowed by CORS (repeatable).
    #[arg(long = "allow-origin")]
    allow_origin: Vec<String>,
    /// Additional host name accepted without HTTPS (repeatable, bare host name only).
    #[arg(long = "allow-host", value_parser = compute_server::cors::parse_allow_host)]
    allow_host: Vec<String>,
    /// Admit only explicit `--allow-origin` entries and the server's own origin (blocks built-in public/loopback origins).
    #[arg(long)]
    strict_origins: bool,
    /// Site certificate (PEM); requires --tls-key.
    #[arg(long, requires = "tls_key")]
    tls_cert: Option<PathBuf>,
    /// Site private key (PEM); requires --tls-cert.
    #[arg(long, requires = "tls_cert")]
    tls_key: Option<PathBuf>,
    /// Serve plain HTTP instead of TLS (loopback only; defaults --listen to 127.0.0.1:8765).
    #[arg(long, conflicts_with = "tls_cert")]
    insecure_http: bool,
    /// Directory of static files served at / (default: www beside the executable).
    #[arg(long)]
    www: Option<PathBuf>,
    /// Maximum request body size in bytes.
    #[arg(long, default_value_t = 4 * 1024 * 1024 * 1024)]
    max_upload_bytes: u64,
    /// Maximum number of file parts per job.
    #[arg(long, default_value_t = 40)]
    max_files: usize,
    /// Map every pairing to one owner; enables projects and data roots.
    #[arg(long)]
    single_owner: bool,
    /// Read-only data root, id=/path (repeatable; single-owner mode).
    #[arg(long = "data-root")]
    data_root: Vec<String>,
    /// Project outputs above this many bytes are listed but not downloadable.
    #[arg(long, default_value_t = compute_server::config::DEFAULT_MAX_DOWNLOAD_BYTES)]
    max_download_bytes: u64,
    /// Slurm runner configuration (JSON): apptainer, image, scratch, profiles.
    #[arg(long)]
    slurm_config: Option<PathBuf>,
    /// Opt-in PACS gateway configuration (JSON): private nodes, limits, audit and cleanup policies.
    #[arg(long)]
    pacs_config: Option<PathBuf>,
}

impl ServeArgs {
    fn listen(&self) -> &str {
        match self.listen.as_deref() {
            Some(addr) => addr,
            None if self.insecure_http => DEFAULT_LISTEN_INSECURE,
            None => DEFAULT_LISTEN_HTTPS,
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,tower_http=warn")),
        )
        .with_target(false)
        .init();
    let cli = Cli::parse();
    let result = match cli.command {
        None => serve(cli.serve, None).await,
        Some(Command::Serve(args)) => serve(args, None).await,
        Some(Command::Doctor(args)) => doctor(args).await,
        Some(Command::Pull(args)) => pull(args).await,
        Some(Command::Unlock(args)) => unlock(args),
        Some(Command::CheckSlurm(args)) => check_slurm(args).await,
        Some(Command::FetchExample(args)) => fetch_example(args, false).await,
        Some(Command::FetchImage(args)) => fetch_example(args, true).await,
        Some(Command::CryoEm(args)) => cryo_em(args).await,
        Some(Command::Pacs(args)) => pacs_command(args).await,
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::FAILURE
        }
    }
}

/// `fetch-example` and `fetch-image`: the same pinned, resumable download.
async fn fetch_example(args: FetchExampleArgs, image: bool) -> Result<(), String> {
    let (example, root) = download(&args.name, &args.dest, image).await?;
    let dest = root.parent().unwrap_or(&root).to_path_buf();
    println!("{} is ready in {}.", example.name, root.display());
    if image {
        for file in &example.files {
            println!("Image: {}", root.join(&file.path).display());
        }
        println!("Then {}.", example.usage);
        return Ok(());
    }
    println!("Serve it as a data root with:");
    println!("  --data-root examples={}", dest.display());
    println!("Then {}.", example.usage);
    Ok(())
}

/// Downloads a pinned example or image into `<dest>/<name>`, resuming and
/// verifying every file; returns it and that directory.
async fn download(
    name: &str,
    dest: &std::path::Path,
    image: bool,
) -> Result<(compute_server::examples::Example, PathBuf), String> {
    use compute_server::examples::{self, Progress};
    let known = if image {
        examples::images()
    } else {
        examples::examples()
    };
    let kind = if image { "image" } else { "example" };
    let example = known
        .iter()
        .find(|example| example.name == name)
        .ok_or_else(|| {
            let names: Vec<&str> = known.iter().map(|example| example.name.as_str()).collect();
            format!("unknown {kind} '{name}'; known: {}", names.join(", "))
        })?;
    std::fs::create_dir_all(dest).map_err(|error| format!("{}: {error}", dest.display()))?;
    let dest = dest
        .canonicalize()
        .map_err(|error| format!("{}: {error}", dest.display()))?;
    eprintln!(
        "Fetching {} ({} files, {}) from {}/{} at {} into {}",
        example.name,
        example.files.len(),
        examples::size(example.bytes()),
        examples::HUGGING_FACE_DATASETS,
        example.repository,
        example.revision,
        dest.join(&example.name).display()
    );
    let sizes: std::collections::HashMap<String, u64> = example
        .files
        .iter()
        .map(|file| (file.path.clone(), file.bytes))
        .collect();
    let mut report = |event: Progress| match event {
        Progress::Verified { path } => eprintln!("  verified    {path}"),
        Progress::Downloading {
            path,
            offset,
            bytes,
        } if offset > 0 => eprintln!(
            "  resuming    {path} at {} of {}",
            examples::size(offset),
            examples::size(bytes)
        ),
        Progress::Downloading { path, bytes, .. } => {
            eprintln!("  downloading {path} ({})", examples::size(bytes))
        }
        Progress::Retrying { path, error } => eprintln!("  retrying    {path}: {error}"),
        Progress::Done { path } => eprintln!(
            "  done        {path} ({}, SHA-256 verified)",
            examples::size(sizes.get(&path).copied().unwrap_or(0))
        ),
    };
    let root = examples::fetch(example, &dest, examples::HUGGING_FACE_DATASETS, &mut report)
        .await
        .map_err(|error| error.to_string())?;
    Ok((example.clone(), root))
}

fn default_data_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("neurodesk-compute")
}

/// Whether `--token` was given as a command-line argument (clap merges it
/// with `NEURODESK_COMPUTE_TOKEN`, so the raw arguments are inspected).
fn token_on_command_line(arguments: impl IntoIterator<Item = std::ffi::OsString>) -> bool {
    arguments.into_iter().any(|argument| {
        let argument = argument.to_string_lossy();
        argument == "--token" || argument.starts_with("--token=")
    })
}

/// In single-owner mode the pairing code file must be readable by its owner only.
fn require_private(path: &std::path::Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(path) {
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err(format!(
                    "{} is readable by other users; run chmod 600 on it",
                    path.display()
                ));
            }
        }
    }
    let _ = path;
    Ok(())
}

fn load_or_create_token(data_dir: &std::path::Path) -> Result<String, String> {
    let path = data_dir.join("token");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    std::fs::create_dir_all(data_dir)
        .map_err(|error| format!("cannot create {}: {error}", data_dir.display()))?;
    tls::write_private(&path, token.as_bytes())
        .map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    Ok(token)
}

/// Prepares `<data-dir>` and its pairing code after settings are validated.
/// Shared by `serve` and `doctor` so both catch an unusable data folder or a
/// readable-by-others token file in the same way.
fn prepare_data_dir(config: &mut ServeConfig) -> Result<(), String> {
    std::fs::create_dir_all(&config.data_dir)
        .map_err(|error| format!("cannot create {}: {error}", config.data_dir.display()))?;
    if config.token.is_empty() {
        config.token = load_or_create_token(&config.data_dir)?;
        if config.single_owner {
            require_private(&config.data_dir.join("token"))?;
        }
    }
    Ok(())
}

/// Runner selection and image defaults shared by all subcommands.
struct Resolved {
    config: ServeConfig,
    self_signed: bool,
}

/// Why resolving command-line arguments failed.
enum ResolveError {
    /// Auto-detection found no runner on this host.
    NoRunner(String),
    /// A flag, path or configuration value is invalid or unusable.
    Settings(String),
}

impl ResolveError {
    fn into_message(self) -> String {
        match self {
            ResolveError::NoRunner(message) | ResolveError::Settings(message) => message,
        }
    }
}

async fn resolve(args: &ServeArgs) -> Result<Resolved, ResolveError> {
    let data_dir = args.data_dir.clone().unwrap_or_else(default_data_dir);
    if args.single_owner && token_on_command_line(std::env::args_os()) {
        return Err(ResolveError::Settings(
            "--single-owner refuses --token on the command line, where other users can read it; use <data-dir>/token (mode 0600) or NEURODESK_COMPUTE_TOKEN"
                .to_string(),
        ));
    }
    let token = args
        .token
        .as_deref()
        .filter(|token| !token.is_empty())
        .unwrap_or_default()
        .to_string();
    let runner = match &args.runner {
        Some(value) => RunnerKind::parse(value).ok_or_else(|| {
            ResolveError::Settings(format!(
                "unknown runner '{value}' (docker, apptainer, native, simulate, slurm)"
            ))
        })?,
        None => detect::auto_detect().await.ok_or_else(|| {
            ResolveError::NoRunner(
                "no runner found: install docker, apptainer or nesvor, or pass --runner simulate"
                    .to_string(),
            )
        })?,
    };
    let apptainer_unpack_bytes = if runner == RunnerKind::Apptainer {
        std::env::var_os(apptainer::UNPACK_BYTES_ENV)
            .map(|value| {
                value.to_string_lossy().parse().map_err(|_| {
                    ResolveError::Settings(format!(
                        "{} must be a positive whole number of bytes",
                        apptainer::UNPACK_BYTES_ENV
                    ))
                })
            })
            .transpose()?
    } else {
        None
    };
    let image = match (&args.image, runner) {
        (Some(image), _) => image.clone(),
        (None, RunnerKind::Apptainer) => data_dir.join(NESVOR_SIMG_NAME).display().to_string(),
        (None, _) => NESVOR_DOCKER_IMAGE.to_string(),
    };
    let retain = humantime::parse_duration(&args.retain).map_err(|error| {
        ResolveError::Settings(format!("invalid --retain '{}': {error}", args.retain))
    })?;
    let gpu = if matches!(runner, RunnerKind::Simulate | RunnerKind::Slurm) || args.cpu {
        Gpu::default()
    } else {
        // Only Docker runs the tools that pin an image.
        let tools = tools::registry();
        let pinned = tools
            .iter()
            .filter(|tool| runner == RunnerKind::Docker && (tool.uses_gpu() || tool.gpu_optional()))
            .filter_map(|tool| Some((tool.pinned_image()?, tool.min_cuda())));
        Gpu::new(runner, image.clone(), pinned.collect())
    };
    let www = args.www.clone().or_else(www::default_www_dir);
    let data_roots = args
        .data_root
        .iter()
        .map(|argument| DataRoot::parse(argument))
        .collect::<Result<Vec<_>, _>>()
        .map_err(ResolveError::Settings)?;
    let slurm_config = args
        .slurm_config
        .as_deref()
        .map(SlurmConfig::load)
        .transpose()
        .map_err(ResolveError::Settings)?;
    let profiles = slurm_config
        .as_ref()
        .map(|config| config.profiles.clone())
        .unwrap_or_else(Profiles::local);
    let slurm = match (runner, slurm_config) {
        (RunnerKind::Slurm, Some(config)) => Some(SlurmSettings {
            config,
            config_path: args.slurm_config.clone(),
            timings: SlurmTimings::default(),
            path: None,
            user: current_user().await.map_err(ResolveError::Settings)?,
        }),
        _ => None,
    };

    let mut self_signed = false;
    let tls_mode = if args.insecure_http {
        TlsMode::Insecure
    } else if let (Some(cert), Some(key)) = (&args.tls_cert, &args.tls_key) {
        TlsMode::Site {
            cert: cert.clone(),
            key: key.clone(),
        }
    } else {
        self_signed = true;
        TlsMode::SelfSigned
    };

    let pacs = match &args.pacs_config {
        Some(path) => Some(
            compute_server::pacs::config::PacsConfig::load(path)
                .map_err(|error| ResolveError::Settings(format!("{}: {error}", path.display())))?,
        ),
        None => None,
    };

    Ok(Resolved {
        config: ServeConfig {
            listen: args.listen().to_string(),
            token,
            data_dir,
            runner,
            startup_warning: None,
            apptainer_unpack_bytes,
            image,
            cpu: args.cpu,
            parallel: args.parallel.max(1),
            retain,
            allow_origins: args.allow_origin.clone(),
            allow_hosts: args.allow_host.clone(),
            strict_origins: args.strict_origins,
            tls: tls_mode,
            www,
            max_upload_bytes: args.max_upload_bytes,
            max_files: args.max_files,
            gpu: gpu.into(),
            sweep_interval: Duration::from_secs(30),
            single_owner: args.single_owner,
            session_idle: compute_server::auth::SESSION_IDLE,
            data_roots,
            max_download_bytes: args.max_download_bytes,
            profiles,
            slurm,
            pacs,
            pacs_config_path: args.pacs_config.clone(),
        },
        self_signed,
    })
}

/// The Unix user the server runs as, for `sacct -u`.
async fn current_user() -> Result<String, String> {
    if let Ok(user) = std::env::var("USER") {
        if !user.is_empty() {
            return Ok(user);
        }
    }
    let probe = detect::probe("id", &["-un"], Duration::from_secs(10)).await;
    if probe.ok && !probe.output.is_empty() {
        Ok(probe.output)
    } else {
        Err("cannot determine the current user (USER is unset and id -un failed)".into())
    }
}

fn listening_urls(config: &ServeConfig, bound: std::net::SocketAddr) -> Vec<String> {
    let scheme = config.scheme();
    let port = bound.port();
    if !bound.ip().is_unspecified() {
        vec![format!("{scheme}://{bound}")]
    } else if config.tls == TlsMode::Insecure {
        vec![format!("{scheme}://127.0.0.1:{port}")]
    } else {
        detect::local_ipv4_addresses()
            .into_iter()
            .map(|ip| format!("{scheme}://{ip}:{port}"))
            .collect()
    }
}

fn tunnel_command(addr: std::net::SocketAddr) -> String {
    let port = addr.port();
    if addr.is_ipv6() {
        format!("ssh -N -L '{port}:{addr}' <user>@<this server>")
    } else {
        format!("ssh -N -L {port}:{addr} <user>@<this server>")
    }
}

fn insecure_tunnel_line(addr: std::net::SocketAddr, has_next_steps: bool) -> Option<String> {
    (!has_next_steps).then(|| format!("tunnel:    {}", tunnel_command(addr)))
}

/// How long Apptainer may take to run `true`; it can have to unpack the image.
const APPTAINER_LIMIT: Duration = Duration::from_secs(60);

fn not_confirmed(limit: Duration) -> String {
    let seconds = limit.as_secs();
    format!("the check timed out after {seconds}s. The server will still try jobs")
}

/// Runs the Apptainer start-up check and cancels it cleanly on Ctrl+C / SIGTERM.
async fn check_apptainer(config: &ServeConfig) -> Result<Start, String> {
    let cancel = tokio_util::sync::CancellationToken::new();
    let check = apptainer::start(config, APPTAINER_LIMIT, cancel.clone());
    tokio::pin!(check);
    tokio::select! {
        result = &mut check => Ok(result),
        _ = wait_for_shutdown() => {
            cancel.cancel();
            let _ = check.await;
            Err("interrupted".to_string())
        }
    }
}

/// Record the paired-client advisory and return details for the server terminal.
async fn apptainer_problem(config: &mut ServeConfig) -> Result<Option<String>, String> {
    let image = std::path::Path::new(&config.image);
    if config.runner != RunnerKind::Apptainer {
        return Ok(None);
    }
    if !detect::simg_present(image) {
        config.startup_warning = Some(StartupWarning::MissingImage);
        return Ok(Some(format!("image {} is missing", image.display())));
    }
    let start = check_apptainer(config).await?;
    config.startup_warning = startup_warning(&start);
    Ok(match start {
        Start::Works => None,
        Start::Unpacks { warning, .. } => Some(warning),
        Start::NoSpace(problem) => Some(format!(
            "jobs are refused while temporary space is too low ({problem}); {}",
            apptainer::UNPACK_FIX
        )),
        Start::Fails(error) => Some(format!(
            "the container check failed ({error}); {}",
            apptainer::start_fix(&error)
        )),
        Start::Unknown(limit) => Some(not_confirmed(limit)),
    })
}

fn startup_warning(start: &Start) -> Option<StartupWarning> {
    match start {
        Start::Works
        | Start::Unpacks {
            confirmed: true, ..
        } => None,
        Start::Unknown(_)
        | Start::Unpacks {
            confirmed: false, ..
        } => Some(StartupWarning::Unconfirmed),
        Start::NoSpace(_) => Some(StartupWarning::LowSpace),
        Start::Fails(_) => Some(StartupWarning::Failed),
    }
}

/// What the jobs of `tool` run on, for the start-up summary.
fn gpu_line(tool: &dyn tools::Tool, gpu: &GpuInfo) -> String {
    let label = tool.label();
    match (&gpu.state, gpu.problem()) {
        (_, Some(problem)) if tool.uses_gpu() => {
            format!(
                "{label} jobs are refused. {}. {}",
                problem.reason, problem.fix
            )
        }
        (_, Some(problem)) => format!("{label} jobs run on the CPU. {}", problem.reason),
        (GpuState::Unknown(reason), _) => {
            format!("{label} jobs are tried on it; not confirmed ({reason})")
        }
        _ => format!(
            "{label} jobs run on {}",
            gpu.name.as_deref().unwrap_or("it")
        ),
    }
}

async fn serve(args: ServeArgs, next_steps: Option<String>) -> Result<(), String> {
    let resolved = resolve(&args).await.map_err(ResolveError::into_message)?;
    let mut config = resolved.config;
    server::validate(&config, &tools::available(&config, tools::registry()))
        .map_err(|error| format!("cannot start server: {error}"))?;
    if let TlsMode::Site { cert, key } = &config.tls {
        server::certificate(cert, key)
            .await
            .map_err(|error| format!("cannot start server: {error}"))?;
    }
    prepare_data_dir(&mut config)?;
    if resolved.self_signed {
        let mut dns_names = vec!["localhost".to_string()];
        if let Some(hostname) = detect::hostname() {
            dns_names.push(hostname);
        }
        let ips: Vec<IpAddr> = detect::local_ipv4_addresses()
            .into_iter()
            .map(IpAddr::V4)
            .collect();
        let files = tls::load_or_create_self_signed(&config.data_dir, &dns_names, &ips)
            .map_err(|error| format!("cannot create self-signed certificate: {error}"))?;
        config.tls = TlsMode::Site {
            cert: files.cert,
            key: files.key,
        };
        if let TlsMode::Site { cert, key } = &config.tls {
            server::certificate(cert, key)
                .await
                .map_err(|error| format!("cannot start server: {error}"))?;
        }
    }
    let apptainer = apptainer_problem(&mut config).await?;
    // Keep one signal listener through startup and serving so a signal sent
    // during the GPU check is not lost between the two phases.
    let shutdown = wait_for_shutdown();
    tokio::pin!(shutdown);
    let start_fut = server::start(config.clone());
    tokio::pin!(start_fut);
    let running = tokio::select! {
        biased;
        _ = &mut shutdown => {
            // Probes run in their own tasks and retain their per-image locks.
            config.gpu.shutdown().await;
            return Err("interrupted".to_string());
        }
        result = &mut start_fut => {
            result.map_err(|error| format!("cannot start server: {error}"))?
        }
    };

    println!("neurodesk-compute {}", compute_server::VERSION);
    println!("listening on:");
    for url in listening_urls(&config, running.addr) {
        println!("  {url}");
    }
    if config.pacs.is_some() && !std::io::IsTerminal::is_terminal(&std::io::stdout()) {
        println!("PACS pairing code hidden on redirected output. Use the configured code or the private token file.");
    } else {
        println!("pair code: {}", config.token);
    }
    println!("runner:    {}", config.runner.id());
    match &config.slurm {
        Some(slurm) => println!("image:     {}", slurm.config.image.display()),
        None => println!("image:     {}", config.image),
    }
    println!("data dir:  {}", config.data_dir.display());
    match config.runner {
        RunnerKind::Slurm => println!("gpu:       per profile on the compute nodes"),
        RunnerKind::Simulate => println!("gpu:       not used"),
        _ if config.cpu => println!("gpu:       disabled (--cpu)"),
        _ => {
            for tool in tools::available(&config, tools::registry()) {
                if tool.uses_gpu() || tool.gpu_optional() {
                    let gpu = running.gpu.info(tool.pinned_image());
                    println!("gpu:       {}", gpu_line(tool.as_ref(), &gpu));
                }
            }
        }
    }
    if let Some(problem) = apptainer {
        println!("apptainer: {problem}");
    }
    if config.runner == RunnerKind::Simulate {
        println!("mode:      SIMULATED - results are placeholders, not reconstructions");
    }
    if config.single_owner {
        println!("owner:     single (every pairing sees the same projects)");
        for root in &config.data_roots {
            println!("data root: {} = {}", root.id, root.path.display());
        }
    }
    match &config.tls {
        TlsMode::Insecure => {
            println!("tls:       off (--insecure-http); loopback only, use site-trusted HTTPS for supported clinical connections");
            if let Some(line) = insecure_tunnel_line(running.addr, next_steps.is_some()) {
                println!("{line}");
            }
            if let Some(hosts) = &running.host_summary {
                println!("hosts:     {hosts} (pass --allow-host for other names)");
            }
        }
        TlsMode::Site { .. } if resolved.self_signed => {
            println!(
                "tls:       self-signed certificate ({})",
                config.data_dir.join("cert.pem").display()
            );
            println!("           Open this URL once in the browser and accept the certificate before connecting from webapps.neurodesk.org");
        }
        TlsMode::Site { cert, .. } => println!("tls:       site certificate {}", cert.display()),
        TlsMode::SelfSigned => {}
    }
    if let Some(dir) = &config.www {
        println!("www:       {}", dir.display());
    }
    if config.runner == RunnerKind::Slurm {
        println!(
            "press Ctrl+C to stop; Slurm jobs keep running and are re-attached at the next start"
        );
    } else {
        println!(
            "press Ctrl+C to stop; active jobs stop at shutdown; results remain until retention expiry"
        );
    }
    if let Some(next_steps) = next_steps {
        println!();
        print!("{next_steps}");
    }

    shutdown.await;
    println!("shutting down");
    running.shutdown().await;
    Ok(())
}

/// `cryo-em`: fetches the RELION image and the tutorial, writes `slurm.json`
/// from `sinfo`, checks the compute nodes after the file changes, then serves
/// the app on loopback and prints how to reach it.
async fn cryo_em(args: CryoEmArgs) -> Result<(), String> {
    use compute_server::runner::slurm::quickstart::{self, Choice};
    let data_dir = args.data_dir.clone().unwrap_or_else(default_data_dir);
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("cannot create {}: {error}", data_dir.display()))?;
    let data_dir = data_dir
        .canonicalize()
        .map_err(|error| format!("{}: {error}", data_dir.display()))?;
    println!("Cryo-EM data directory: {}", data_dir.display());
    println!("Compute nodes must read and write it; pass --data-dir to use another place.");

    let config_path = data_dir.join("slurm.json");
    let site_flags =
        args.gpu_partition.is_some() || args.cpu_partition.is_some() || args.account.is_some();
    if config_path.exists() && site_flags {
        return Err(format!(
            "{} already exists, so --account and the partition flags would be ignored; edit it, or rename it as a backup and rerun to write a new one",
            config_path.display()
        ));
    }
    if config_path.exists() {
        println!(
            "Using {} (edit it to change partitions or resources, or rename it as a backup to write a new one).",
            config_path.display()
        );
    } else {
        let apptainer = detect::which("apptainer")
            .ok_or("apptainer is not on PATH; load it (e.g. module load apptainer) and rerun")?;
        let sinfo = detect::probe("sinfo", &["-h", "-o", "%P %G"], Duration::from_secs(60)).await;
        if !sinfo.ok {
            return Err(format!(
                "sinfo failed; run this on a host that submits Slurm jobs: {}",
                sinfo.output
            ));
        }
        let (scontrol_nodes, scontrol_parts) = tokio::join!(
            detect::probe("scontrol", &["show", "node", "-o"], Duration::from_secs(60)),
            detect::probe(
                "scontrol",
                &["show", "partition", "-o"],
                Duration::from_secs(60)
            ),
        );
        let nodes = if scontrol_nodes.ok {
            quickstart::nodes(&scontrol_nodes.output)
        } else {
            Vec::new()
        };
        let limits = if scontrol_parts.ok {
            quickstart::partition_limits(&scontrol_parts.output)
        } else {
            std::collections::BTreeMap::new()
        };
        let found = quickstart::partitions(&sinfo.output);
        let gpu_partition = match (&args.gpu_partition, found.gpu.first()) {
            (Some(partition), _) => partition.clone(),
            (None, Some(partition)) => partition.clone(),
            (None, None) => {
                return Err("sinfo lists no partition with GPUs; pass --gpu-partition NAME".into())
            }
        };
        let cpu_partition = args.cpu_partition.clone().or_else(|| found.cpu.clone());
        let cpu =
            quickstart::size_profile(&found, &nodes, &limits, cpu_partition.as_deref(), false);
        let gpu = quickstart::size_profile(&found, &nodes, &limits, Some(&gpu_partition), true);
        let userns = quickstart::env_userns(std::env::var("APPTAINER_USERNS").ok().as_deref());
        let image = data_dir
            .join("images")
            .join("relion")
            .join(compute_server::examples::RELION_IMAGE_FILE);
        let choice = Choice {
            cpu_partition: cpu_partition.as_deref(),
            gpu_partition: &gpu_partition,
            cpu,
            gpu,
            account: args.account.as_deref(),
            userns,
        };
        let text = quickstart::config_json(&apptainer, &image, &choice);
        SlurmConfig::parse(&text)?;
        std::fs::write(&config_path, &text)
            .map_err(|error| format!("cannot write {}: {error}", config_path.display()))?;
        print!(
            "{}",
            quickstart::write_summary(
                &config_path,
                &found,
                &choice,
                args.cpu_partition.is_some(),
                args.gpu_partition.is_some(),
            )
        );
    }
    let config = SlurmConfig::load(&config_path)?;

    if !config.image.exists() {
        let pinned =
            std::path::Path::new("relion").join(compute_server::examples::RELION_IMAGE_FILE);
        let image_dir = config
            .image
            .ancestors()
            .nth(2)
            .filter(|_| config.image.ends_with(&pinned))
            .map(PathBuf::from)
            .ok_or_else(|| {
                format!(
                    "the image {} in slurm.json does not exist",
                    config.image.display()
                )
            })?;
        download("relion", &image_dir, true).await?;
    }
    let examples = data_dir.join("examples");
    download("relion-tutorial", &examples, false).await?;

    let mut roots = vec![format!("examples={}", examples.display())];
    roots.extend(args.data_root.iter().cloned());

    let marker = data_dir.join("slurm-check.json");
    let current = std::fs::read_to_string(&config_path).unwrap_or_default();
    let checked = std::fs::read_to_string(&marker).ok().as_deref() == Some(current.as_str());
    if args.skip_check {
        println!("Skipping the compute-node check (--skip-check).");
    } else if checked {
        println!("Compute nodes already checked with this slurm.json.");
    } else {
        let settings = SlurmSettings {
            config: config.clone(),
            config_path: Some(config_path.clone()),
            timings: SlurmTimings::default(),
            path: None,
            user: current_user().await?,
        };
        let parsed = roots
            .iter()
            .map(|argument| DataRoot::parse(argument))
            .collect::<Result<Vec<_>, _>>()?;
        println!("Checking the compute nodes with one short job per profile (this waits in the queue)...");
        let timeout = Duration::from_secs(60 * 60);
        let (cpu, gpu) = tokio::join!(
            probe::check(
                &settings,
                &data_dir,
                &parsed,
                "cpu",
                timeout,
                probe::Source::CryoEm
            ),
            probe::check(
                &settings,
                &data_dir,
                &parsed,
                "gpu",
                timeout,
                probe::Source::CryoEm
            )
        );
        let mut passed = true;
        for (name, report) in [("cpu", cpu), ("gpu", gpu)] {
            println!("Profile {name}:");
            match report {
                Ok(report) => {
                    print!("{}", report.render());
                    passed &= report.passed();
                }
                Err(error) => {
                    println!("  {error}");
                    passed = false;
                }
            }
        }
        if !passed {
            return Err(format!(
                "the compute-node check failed; edit {} (partition, account, resources, or \"userns\": true) and rerun, or rename it as a backup and rerun to write a new one",
                config_path.display()
            ));
        }
        std::fs::write(&marker, &current)
            .map_err(|error| format!("cannot write {}: {error}", marker.display()))?;
    }

    let serve_args = cryo_em_serve_args(
        &config_path,
        &data_dir,
        args.port,
        &roots,
        &args.allow_origin,
    )?;
    let user = current_user().await?;
    let fqdn = detect::probe("hostname", &["-f"], Duration::from_secs(10)).await;
    let host = if fqdn.ok && !fqdn.output.is_empty() {
        fqdn.output
    } else {
        detect::hostname().unwrap_or_else(|| "<this host>".into())
    };
    let port = args.port;
    let next_steps = format!(
        "Next, on your own computer:\n  1. ssh -N -L {port}:127.0.0.1:{port} {user}@{host}\n  2. Open http://localhost:{port}/cryo-em/ and pair with the code above.\nKeep this running (inside tmux, detach with Ctrl+B then D).\n"
    );
    serve(serve_args, Some(next_steps)).await.map_err(|error| {
        if error.contains("--test-only refuses profile") {
            format!(
                "{error}, or rename {} as a backup and rerun cryo-em to write a new one",
                config_path.display()
            )
        } else {
            error
        }
    })
}

/// The `serve` flags `cryo-em` starts with: single-owner Slurm on loopback HTTP.
fn cryo_em_serve_args(
    config: &std::path::Path,
    data_dir: &std::path::Path,
    port: u16,
    roots: &[String],
    allow_origins: &[String],
) -> Result<ServeArgs, String> {
    let mut words: Vec<String> = vec![
        "neurodesk-compute".into(),
        "--single-owner".into(),
        "--runner".into(),
        "slurm".into(),
        "--insecure-http".into(),
        "--slurm-config".into(),
        config.display().to_string(),
        "--data-dir".into(),
        data_dir.display().to_string(),
        "--listen".into(),
        format!("127.0.0.1:{port}"),
    ];
    for root in roots {
        words.extend(["--data-root".into(), root.clone()]);
    }
    for origin in allow_origins {
        words.extend(["--allow-origin".into(), origin.clone()]);
    }
    ServeOnly::try_parse_from(words)
        .map(|parsed| parsed.serve)
        .map_err(|error| error.to_string())
}

async fn wait_for_shutdown() {
    let ctrl_c = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        let mut terminate =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(signal) => signal,
                Err(_) => {
                    let _ = ctrl_c.await;
                    return;
                }
            };
        tokio::select! {
            _ = ctrl_c => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = ctrl_c.await;
    }
}

/// `doctor`: checks the host, then reports for each tool whether its jobs can
/// run here and how to fix what is missing. Fails when `serve` would refuse the
/// same flags and when no tool is ready, so a host set up for one tool passes.
async fn doctor(args: ServeArgs) -> Result<(), String> {
    let report = |label: &str, good: bool, detail: &str| {
        println!("[{}] {label}: {detail}", if good { "ok" } else { "--" });
    };
    let yes_no = |present: bool| if present { "yes" } else { "no" };

    println!("host:");
    let docker_present = detect::which("docker").is_some();
    report("docker on PATH", docker_present, yes_no(docker_present));
    let mut docker_ok = false;
    if docker_present {
        let info = detect::docker_info().await;
        docker_ok = info.ok;
        report(
            "docker info",
            info.ok,
            if info.ok {
                "daemon reachable"
            } else {
                info.output.lines().last().unwrap_or("failed")
            },
        );
    }
    let host_gpu = detect::host_gpu().await;
    match (&host_gpu.name, &host_gpu.state) {
        (Some(name), _) => report("nvidia-smi on host", true, name),
        (None, GpuState::Missing(error) | GpuState::Unknown(error)) => {
            report("nvidia-smi on host", false, error)
        }
        (None, _) => report("nvidia-smi on host", false, "no name reported"),
    }
    let apptainer_present = detect::which("apptainer").is_some();
    report(
        "apptainer on PATH",
        apptainer_present,
        yes_no(apptainer_present),
    );
    let nesvor = detect::which("nesvor");
    report("nesvor on PATH", nesvor.is_some(), yes_no(nesvor.is_some()));

    let resolved = match resolve(&args).await {
        Ok(resolved) => resolved,
        Err(ResolveError::NoRunner(message)) => {
            report("runner", false, &message);
            return Err("no usable runner".to_string());
        }
        Err(ResolveError::Settings(message)) => {
            report("start-up settings", false, &message);
            return Err("neurodesk-compute serve refuses these flags".to_string());
        }
    };
    let mut config = resolved.config;
    let tools = tools::registry();
    let available = tools::available(&config, tools.clone());
    let validated: Result<Vec<std::net::SocketAddr>, String> =
        match server::validate(&config, &available) {
            Err(error) => Err(error.to_string()),
            Ok(addrs) => match &config.tls {
                TlsMode::Site { cert, key } => server::certificate(cert, key)
                    .await
                    .map(|_| addrs)
                    .map_err(|error| error.to_string()),
                TlsMode::Insecure | TlsMode::SelfSigned => Ok(addrs),
            },
        }
        .and_then(|addrs| {
            prepare_data_dir(&mut config)?;
            Ok(addrs)
        });
    let addrs = match validated {
        Ok(addrs) => addrs,
        Err(error) => {
            report("start-up settings", false, &error);
            return Err("neurodesk-compute serve refuses these flags".to_string());
        }
    };
    let runner_problem: Option<(String, String)> = match config.runner {
        RunnerKind::Docker if !docker_ok => Some((
            "Docker is not reachable".into(),
            "start Docker, and check that docker info works for your user".into(),
        )),
        RunnerKind::Apptainer if !apptainer_present => Some((
            "apptainer is not on PATH".into(),
            "install Apptainer, or load its module".into(),
        )),
        RunnerKind::Apptainer if detect::simg_present(std::path::Path::new(&config.image)) => {
            const CHECK: &str = "container in Apptainer";
            let start = check_apptainer(&config).await?;
            config.startup_warning = startup_warning(&start);
            match start {
                Start::Works => {
                    report(CHECK, true, "starts");
                    None
                }
                Start::Unpacks {
                    warning,
                    confirmed: true,
                } => {
                    report(CHECK, true, &format!("starts (warning: {warning})"));
                    None
                }
                Start::Unpacks {
                    warning,
                    confirmed: false,
                } => {
                    report(CHECK, false, &warning);
                    None
                }
                Start::NoSpace(problem) => {
                    report(CHECK, false, &problem);
                    let note = format!("Apptainer cannot unpack the image ({problem})");
                    Some((note, apptainer::UNPACK_FIX.to_string()))
                }
                Start::Unknown(limit) => {
                    report(CHECK, false, &not_confirmed(limit));
                    None
                }
                Start::Fails(error) => {
                    report(CHECK, false, &error);
                    let problem = format!("Apptainer cannot start a container ({error})");
                    Some((problem, apptainer::start_fix(&error).to_string()))
                }
            }
        }
        RunnerKind::Native if config.cpu => {
            // The interpreter a CPU job starts, which need not be nesvor's own.
            let imports = ["-c", tools::nesvor::CPU_IMPORTS];
            let python = detect::probe("python3", &imports, Duration::from_secs(120)).await;
            let found = detect::which("python3");
            let name = found.map_or("python3".into(), |path| path.display().to_string());
            let problem = (!python.ok).then(|| {
                let error = detect::said(&python.output);
                format!("{name} cannot import NeSVoR ({error})")
            });
            report(
                "NeSVoR in python3",
                python.ok,
                problem.as_deref().unwrap_or(&name),
            );
            problem.map(|problem| (problem, doctor::python_fix(nesvor.as_deref())))
        }
        RunnerKind::Native if nesvor.is_none() => {
            Some(("nesvor is not on PATH".into(), doctor::python_fix(None)))
        }
        RunnerKind::Slurm => slurm_problem(&config),
        _ => None,
    };
    report(
        "runner",
        runner_problem.is_none() && config.startup_warning.is_none(),
        runner_problem
            .as_ref()
            .map_or(config.runner.id(), |(problem, _)| problem),
    );
    if runner_problem.is_none() {
        let check = config.gpu.check();
        tokio::pin!(check);
        tokio::select! {
            biased;
            _ = wait_for_shutdown() => {
                config.gpu.shutdown().await;
                return Err("interrupted".to_string());
            }
            () = &mut check => {}
        }
    }

    println!("tools:");
    let mut states = Vec::with_capacity(tools.len());
    for tool in &tools {
        let offered = tools::find(&available, tool.id()).is_some();
        let image_present = match doctor::image(&config, tool.as_ref()) {
            Some(image) if offered && runner_problem.is_none() => match config.runner {
                RunnerKind::Docker => detect::docker_image_present(image).await,
                _ => detect::simg_present(std::path::Path::new(image)),
            },
            _ => false,
        };
        let line = doctor::readiness(
            &config,
            runner_problem
                .as_ref()
                .map(|(problem, fix)| (problem.as_str(), fix.as_str())),
            tool.as_ref(),
            offered,
            image_present,
        );
        states.push(line.state);
        println!("{line}");
    }

    println!("urls:");
    for url in listening_urls(&config, addrs[0]) {
        println!("  {url}");
    }
    println!("data dir: {}", config.data_dir.display());
    doctor_result(&states)
}

fn doctor_result(states: &[doctor::ReadinessState]) -> Result<(), String> {
    use doctor::ReadinessState::{Ready, Unconfirmed};
    let ready = states.iter().filter(|&&state| state == Ready).count();
    println!("{ready} of {} tools ready", states.len());
    if ready > 0 {
        Ok(())
    } else if states.contains(&Unconfirmed) {
        Err("Apptainer startup was not confirmed.".into())
    } else {
        Err("no tool is ready; set up at least one".to_string())
    }
}

/// What keeps the Slurm runner from starting, as far as this host shows.
fn slurm_problem(config: &ServeConfig) -> Option<(String, String)> {
    let commands = compute_server::runner::slurm::commands::COMMANDS;
    if let Some(command) = commands.iter().find(|name| detect::which(name).is_none()) {
        return Some((
            format!("{command} is not on PATH"),
            "run this on a host that submits Slurm jobs".into(),
        ));
    }
    let image = &config.slurm.as_ref()?.config.image;
    (!detect::simg_present(image)).then(|| {
        (
            format!("image {} is missing", image.display()),
            "run neurodesk-compute fetch-image relion --dest DIR and name its path in slurm.json"
                .into(),
        )
    })
}

async fn pull(args: ServeArgs) -> Result<(), String> {
    let config = resolve(&args)
        .await
        .map_err(ResolveError::into_message)?
        .config;
    if config.runner == RunnerKind::Apptainer {
        std::fs::create_dir_all(&config.data_dir)
            .map_err(|error| format!("cannot create {}: {error}", config.data_dir.display()))?;
    }
    let Some(command) = doctor::pull_command(&config, &config.image) else {
        println!("nothing to pull for runner '{}'", config.runner.id());
        return Ok(());
    };
    println!("{}", command.join(" "));
    let status = tokio::process::Command::new(&command[0])
        .args(&command[1..])
        .status()
        .await;
    match status {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("pull exited with {status}")),
        Err(error) => Err(format!("cannot run pull: {error}")),
    }
}

fn unlock(args: UnlockArgs) -> Result<(), String> {
    let data_dir = args.data_dir.unwrap_or_else(default_data_dir);
    let message = instance::unlock(&data_dir)?;
    println!("{message}");
    Ok(())
}

async fn check_slurm(args: CheckSlurmArgs) -> Result<(), String> {
    let data_dir = args.data_dir.unwrap_or_else(default_data_dir);
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("cannot create {}: {error}", data_dir.display()))?;
    let roots = args
        .data_root
        .iter()
        .map(|argument| DataRoot::parse(argument))
        .collect::<Result<Vec<_>, _>>()?;
    let timeout = humantime::parse_duration(&args.timeout)
        .map_err(|error| format!("invalid --timeout '{}': {error}", args.timeout))?;
    let settings = SlurmSettings {
        config: SlurmConfig::load(&args.slurm_config)?,
        config_path: Some(args.slurm_config.clone()),
        timings: SlurmTimings::default(),
        path: None,
        user: current_user().await?,
    };
    let report = probe::check(
        &settings,
        &data_dir,
        &roots,
        &args.profile,
        timeout,
        probe::Source::CheckSlurm,
    )
    .await?;
    print!("{}", report.render());
    if report.passed() {
        Ok(())
    } else {
        Err("check-slurm found problems".into())
    }
}

async fn pacs_command(args: PacsArgs) -> Result<(), String> {
    use compute_server::auth::{SessionPolicy, Sessions, SESSION_IDLE};
    use compute_server::pacs::config::{PacsConfig, PacsOperation};
    use compute_server::pacs::operator::{self, OperatorRequest};
    use compute_server::pacs::store::{OwnerGrant, PacsStore, SlotTransferStatus, StudyScope};
    use std::sync::Arc;

    let open_offline = |data_dir: &std::path::Path,
                        pacs_config: &std::path::Path|
     -> Result<(instance::Locks, Arc<PacsStore>, bool), String> {
        std::fs::create_dir_all(data_dir)
            .map_err(|e| format!("cannot create {}: {e}", data_dir.display()))?;
        let locks = instance::acquire(data_dir, false).map_err(|e| {
            format!(
                "cannot open offline PACS state (a live server holds the lock without a reachable operator socket): {e}"
            )
        })?;
        let single_owner = operator::read_runtime_mode(data_dir)
            .map(|m| m.single_owner)
            .unwrap_or(false);
        let cfg =
            PacsConfig::load(pacs_config).map_err(|e| format!("{}: {e}", pacs_config.display()))?;
        let sessions = Arc::new(
            Sessions::load(
                data_dir,
                SessionPolicy {
                    single_owner,
                    idle: SESSION_IDLE,
                },
            )
            .map_err(|e| e.to_string())?,
        );
        let store =
            PacsStore::open_offline(data_dir, cfg, Some(pacs_config.to_path_buf()), sessions)
                .map_err(|e| e.to_string())?;
        Ok((locks, store, single_owner))
    };

    match args.action {
        PacsAction::RotatePairingCode { data_dir, code } => {
            std::fs::create_dir_all(&data_dir)
                .map_err(|e| format!("cannot create {}: {e}", data_dir.display()))?;
            let token = match code {
                Some(c) if !c.trim().is_empty() => c.trim().to_string(),
                _ => {
                    let mut bytes = [0u8; 32];
                    rand::rng().fill_bytes(&mut bytes);
                    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
                }
            };
            let path = data_dir.join("token");
            tls::write_private(&path, token.as_bytes())
                .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
            if let Some(resp) = compute_server::pacs::operator::try_send(
                &data_dir,
                &compute_server::pacs::operator::OperatorRequest::RotatePairingCode {
                    token: token.clone(),
                },
            )
            .await?
            {
                if !resp.ok {
                    return Err(resp
                        .error
                        .unwrap_or_else(|| "live pairing code rotation failed".to_string()));
                }
            }
            println!("{token}");
            Ok(())
        }
        PacsAction::Grant {
            data_dir,
            pacs_config,
            owner,
            principal,
            node,
            operations,
            output_families,
            allow_all_studies,
            patient_ids,
            study_uids,
            modalities,
            granted_by,
        } => {
            let mut ops = Vec::new();
            for op in operations {
                match op.trim() {
                    "search" => ops.push(PacsOperation::Search),
                    "retrieve" => ops.push(PacsOperation::Retrieve),
                    "store" => ops.push(PacsOperation::Store),
                    other => return Err(format!("unknown operation '{other}'")),
                }
            }
            let grant = OwnerGrant {
                owner,
                principal,
                node_id: node,
                operations: ops,
                output_families,
                study_scope: StudyScope {
                    allow_all_studies,
                    patient_ids,
                    study_instance_uids: study_uids,
                    modalities,
                },
                granted_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                granted_by,
            };
            if let Some(resp) = operator::try_send(
                &data_dir,
                &OperatorRequest::Grant {
                    grant: grant.clone(),
                },
            )
            .await?
            {
                if resp.ok {
                    println!("granted");
                    return Ok(());
                }
                return Err(resp.error.unwrap_or_else(|| "grant failed".into()));
            }
            let (_locks, store, single_owner) = open_offline(&data_dir, &pacs_config)?;
            if single_owner {
                store.shutdown();
                return Err(
                    "cannot grant PACS access: data-dir is configured for single-owner mode".into(),
                );
            }
            store.grant_owner(grant).map_err(|e| e.message)?;
            store.shutdown();
            println!("granted");
            Ok(())
        }
        PacsAction::RevokeOwner {
            data_dir,
            pacs_config,
            owner,
            operator: op_name,
        } => {
            if let Some(resp) = operator::try_send(
                &data_dir,
                &OperatorRequest::RevokeOwner {
                    owner: owner.clone(),
                    operator: op_name.clone(),
                },
            )
            .await?
            {
                if resp.ok {
                    println!("revoked");
                    return Ok(());
                }
                return Err(resp.error.unwrap_or_else(|| "revoke failed".into()));
            }
            let (_locks, store, _single_owner) = open_offline(&data_dir, &pacs_config)?;
            store
                .revoke_owner(&owner, &op_name)
                .map_err(|e| e.message)?;
            store.run_cleanups().await;
            store.shutdown();
            println!("revoked");
            Ok(())
        }
        PacsAction::ListTransfers {
            data_dir,
            pacs_config,
        } => {
            if let Some(resp) =
                operator::try_send(&data_dir, &OperatorRequest::ListTransfers).await?
            {
                if resp.ok {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&resp.result.unwrap_or_default())
                            .map_err(|e| e.to_string())?
                    );
                    return Ok(());
                }
                return Err(resp.error.unwrap_or_else(|| "list-transfers failed".into()));
            }
            let (_locks, store, _single_owner) = open_offline(&data_dir, &pacs_config)?;
            let list = store.list_all_transfers();
            store.shutdown();
            println!(
                "{}",
                serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        PacsAction::AuthorizeRevision {
            data_dir,
            pacs_config,
            transfer_id,
            operator: op_name,
            reviewed_destination,
        } => {
            if let Some(resp) = operator::try_send(
                &data_dir,
                &OperatorRequest::AuthorizeRevision {
                    transfer_id: transfer_id.clone(),
                    operator: op_name.clone(),
                    reviewed_destination: reviewed_destination.clone(),
                },
            )
            .await?
            {
                if resp.ok {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&resp.result.unwrap_or_default())
                            .map_err(|e| e.to_string())?
                    );
                    return Ok(());
                }
                return Err(resp
                    .error
                    .unwrap_or_else(|| "authorize-revision failed".into()));
            }
            let (_locks, store, single_owner) = open_offline(&data_dir, &pacs_config)?;
            if single_owner {
                store.shutdown();
                return Err(
                    "cannot resume PACS delivery: data-dir is configured for single-owner mode"
                        .into(),
                );
            }
            let snap = store
                .authorize_revision(&transfer_id, &op_name, &reviewed_destination)
                .map_err(|e| e.message)?;
            store.shutdown();
            println!(
                "{}",
                serde_json::to_string_pretty(&snap).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        PacsAction::RecordSlotEvidence {
            data_dir,
            pacs_config,
            transfer_id,
            slot,
            status,
            operator: op_name,
            note,
        } => {
            let outcome = match status.as_str() {
                "accepted" => SlotTransferStatus::Accepted,
                "accepted_with_warning" => SlotTransferStatus::AcceptedWithWarning,
                "rejected" => SlotTransferStatus::Rejected,
                "unknown" => SlotTransferStatus::Unknown,
                other => return Err(format!("unknown slot status '{other}'")),
            };
            if let Some(resp) = operator::try_send(
                &data_dir,
                &OperatorRequest::RecordSlotEvidence {
                    transfer_id: transfer_id.clone(),
                    slot,
                    status: outcome,
                    operator: op_name.clone(),
                    note: note.clone(),
                },
            )
            .await?
            {
                if resp.ok {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&resp.result.unwrap_or_default())
                            .map_err(|e| e.to_string())?
                    );
                    return Ok(());
                }
                return Err(resp
                    .error
                    .unwrap_or_else(|| "record-slot-evidence failed".into()));
            }
            let (_locks, store, _single_owner) = open_offline(&data_dir, &pacs_config)?;
            let snap = store
                .record_slot_evidence(&transfer_id, slot, outcome, &op_name, &note)
                .map_err(|e| e.message)?;
            store.shutdown();
            println!(
                "{}",
                serde_json::to_string_pretty(&snap).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        PacsAction::RecordViewerConfirmation {
            data_dir,
            pacs_config,
            transfer_id,
            operator: op_name,
            viewer_product,
            viewer_version,
            patient_verified,
            study_verified,
            geometry_verified,
            units_verified,
            notes,
        } => {
            if let Some(resp) = operator::try_send(
                &data_dir,
                &OperatorRequest::RecordViewerConfirmation {
                    transfer_id: transfer_id.clone(),
                    operator: op_name.clone(),
                    viewer_product: viewer_product.clone(),
                    viewer_version: viewer_version.clone(),
                    patient_verified,
                    study_verified,
                    geometry_verified,
                    units_verified,
                    notes: notes.clone(),
                },
            )
            .await?
            {
                if resp.ok {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&resp.result.unwrap_or_default())
                            .map_err(|e| e.to_string())?
                    );
                    return Ok(());
                }
                return Err(resp
                    .error
                    .unwrap_or_else(|| "record-viewer-confirmation failed".into()));
            }
            let (_locks, store, _single_owner) = open_offline(&data_dir, &pacs_config)?;
            let snap = store
                .record_viewer_confirmation(
                    &transfer_id,
                    &op_name,
                    &viewer_product,
                    &viewer_version,
                    patient_verified,
                    study_verified,
                    geometry_verified,
                    units_verified,
                    &notes,
                )
                .map_err(|e| e.message)?;
            store.shutdown();
            println!(
                "{}",
                serde_json::to_string_pretty(&snap).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        PacsAction::ListProtected {
            data_dir,
            pacs_config,
        } => {
            if let Some(resp) =
                operator::try_send(&data_dir, &OperatorRequest::ListProtected).await?
            {
                if resp.ok {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&resp.result.unwrap_or_default())
                            .map_err(|e| e.to_string())?
                    );
                    return Ok(());
                }
                return Err(resp.error.unwrap_or_else(|| "list-protected failed".into()));
            }
            let (_locks, store, _single_owner) = open_offline(&data_dir, &pacs_config)?;
            let list = store.protected_deliveries();
            store.shutdown();
            println!(
                "{}",
                serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        PacsAction::ResolveProtected {
            data_dir,
            pacs_config,
            record_id,
            operator: op_name,
            status,
        } => {
            if let Some(resp) = operator::try_send(
                &data_dir,
                &OperatorRequest::ResolveProtected {
                    record_id: record_id.clone(),
                    operator: op_name.clone(),
                    remediation_status: status.clone(),
                },
            )
            .await?
            {
                if resp.ok {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&resp.result.unwrap_or_default())
                            .map_err(|e| e.to_string())?
                    );
                    return Ok(());
                }
                return Err(resp
                    .error
                    .unwrap_or_else(|| "resolve-protected failed".into()));
            }
            let (_locks, store, _single_owner) = open_offline(&data_dir, &pacs_config)?;
            let rec = store
                .resolve_protected_delivery(&record_id, &op_name, &status)
                .map_err(|e| e.message)?;
            store.shutdown();
            println!(
                "{}",
                serde_json::to_string_pretty(&rec).map_err(|e| e.to_string())?
            );
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_apptainer_warns_about_a_missing_local_image() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = ServeConfig::simulated(dir.path().to_owned(), "test");
        config.image = dir.path().join("absent.simg").display().to_string();
        assert_eq!(apptainer_problem(&mut config).await.unwrap(), None);
        assert_eq!(config.startup_warning, None);
        config.runner = RunnerKind::Apptainer;
        let detail = apptainer_problem(&mut config).await.unwrap().unwrap();
        assert!(detail.contains("absent.simg"));
        assert_eq!(config.startup_warning, Some(StartupWarning::MissingImage));
    }

    #[test]
    fn apptainer_timeout_never_counts_as_ready_with_or_without_an_unpack_marker() {
        let mut config = ServeConfig::simulated(PathBuf::new(), "test");
        config.runner = RunnerKind::Apptainer;
        config.cpu = true;
        let tools = tools::registry();
        let tool = tools::find(&tools, "nesvor").unwrap();
        for check in [
            Start::Unknown(APPTAINER_LIMIT),
            Start::Unpacks {
                confirmed: false,
                warning: "unpacking timed out".into(),
            },
        ] {
            config.startup_warning = startup_warning(&check);
            let line = doctor::readiness(&config, None, tool.as_ref(), true, true);
            assert_eq!(line.state, doctor::ReadinessState::Unconfirmed);
            assert!(line.to_string().contains("unconfirmed"));
            assert!(line.to_string().contains("squashfuse"));
            let error = doctor_result(&[line.state, doctor::ReadinessState::NotReady]).unwrap_err();
            assert!(error.contains("not confirmed"));
            let missing = doctor::readiness(&config, None, tool.as_ref(), true, false);
            assert!(missing.to_string().contains("not ready"));
            assert!(doctor_result(&[missing.state])
                .unwrap_err()
                .contains("no tool is ready"));
        }
        config.startup_warning = startup_warning(&Start::Unpacks {
            confirmed: true,
            warning: "slow".into(),
        });
        let ready = doctor::readiness(&config, None, tool.as_ref(), true, true);
        assert_eq!(ready.state, doctor::ReadinessState::Ready);
        assert!(doctor_result(&[doctor::ReadinessState::NotReady, ready.state]).is_ok());
    }

    #[test]
    fn apptainer_startup_warnings_distinguish_low_space_and_launch_failures() {
        assert_eq!(
            startup_warning(&Start::NoSpace("scratch full".into())),
            Some(StartupWarning::LowSpace)
        );
        assert_eq!(
            startup_warning(&Start::Fails("mount failed".into())),
            Some(StartupWarning::Failed)
        );
        assert_eq!(startup_warning(&Start::Works), None);
    }

    #[test]
    fn detects_a_token_on_the_command_line() {
        let arguments = |words: &[&str]| -> Vec<std::ffi::OsString> {
            words.iter().map(std::ffi::OsString::from).collect()
        };
        assert!(token_on_command_line(arguments(&[
            "nc", "serve", "--token", "x"
        ])));
        assert!(token_on_command_line(arguments(&["nc", "--token=x"])));
        assert!(!token_on_command_line(arguments(&[
            "nc",
            "serve",
            "--single-owner"
        ])));
        assert!(!token_on_command_line(arguments(&["nc", "--tokens"])));
    }

    #[test]
    fn single_owner_refuses_a_world_readable_token_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("token");
        std::fs::write(&path, "code").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(require_private(&path).unwrap_err().contains("chmod 600"));
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(require_private(&path).is_ok());
    }

    #[test]
    fn cryo_em_serves_single_owner_slurm_on_loopback() {
        let args = cryo_em_serve_args(
            std::path::Path::new("/d/slurm.json"),
            std::path::Path::new("/d"),
            8790,
            &["examples=/d/examples".into(), "facility=/scratch/in".into()],
            &["https://microscopyapps.sciget.org".into()],
        )
        .unwrap();
        assert!(args.single_owner && args.insecure_http);
        assert_eq!(args.runner.as_deref(), Some("slurm"));
        assert_eq!(args.listen(), "127.0.0.1:8790");
        assert_eq!(args.slurm_config, Some(PathBuf::from("/d/slurm.json")));
        assert_eq!(args.data_dir, Some(PathBuf::from("/d")));
        assert_eq!(
            args.data_root,
            ["examples=/d/examples", "facility=/scratch/in"]
        );
        assert_eq!(args.allow_origin, ["https://microscopyapps.sciget.org"]);
        assert_eq!(args.www, None);
        let cli = Cli::parse_from([
            "neurodesk-compute",
            "cryo-em",
            "--gpu-partition",
            "volta",
            "--allow-origin",
            "https://microscopyapps.sciget.org",
        ]);
        let Some(Command::CryoEm(args)) = cli.command else {
            panic!("cryo-em");
        };
        assert_eq!(args.gpu_partition.as_deref(), Some("volta"));
        assert_eq!(args.allow_origin, ["https://microscopyapps.sciget.org"]);
        assert_eq!(args.port, 8765);
        assert!(Cli::try_parse_from(["neurodesk-compute", "cryo-em", "--port", "0"]).is_err());
        let min_port = Cli::parse_from(["neurodesk-compute", "cryo-em", "--port", "1"]);
        let Some(Command::CryoEm(min_args)) = min_port.command else {
            panic!("cryo-em");
        };
        assert_eq!(min_args.port, 1);
    }

    #[test]
    fn parses_the_new_flags() {
        let cli = Cli::parse_from([
            "neurodesk-compute",
            "serve",
            "--single-owner",
            "--data-root",
            "facility=/scratch",
            "--data-root",
            "examples=/data/examples",
            "--max-download-bytes",
            "1024",
            "--slurm-config",
            "/etc/nd/slurm.json",
            "--runner",
            "slurm",
            "--allow-host",
            "compute.example",
            "--allow-host",
            "alias.example",
        ]);
        let Some(Command::Serve(args)) = cli.command else {
            panic!("serve");
        };
        assert!(args.single_owner);
        assert_eq!(args.data_root.len(), 2);
        assert_eq!(args.max_download_bytes, 1024);
        assert_eq!(args.allow_host, ["compute.example", "alias.example"]);
        for bad in [
            "https://compute.example",
            "compute.example:8765",
            "compute.example/api",
        ] {
            assert!(
                Cli::try_parse_from(["neurodesk-compute", "serve", "--allow-host", bad]).is_err(),
                "{bad}"
            );
        }
        let cli = Cli::parse_from(["neurodesk-compute", "unlock", "--data-dir", "/d"]);
        assert!(matches!(cli.command, Some(Command::Unlock(_))));
        let cli = Cli::parse_from([
            "neurodesk-compute",
            "check-slurm",
            "--slurm-config",
            "/c.json",
            "--profile",
            "gpu-4",
        ]);
        assert!(matches!(cli.command, Some(Command::CheckSlurm(_))));
        let cli = Cli::parse_from([
            "neurodesk-compute",
            "fetch-example",
            "relion-tutorial",
            "--dest",
            "/scratch/examples",
        ]);
        let Some(Command::FetchExample(args)) = cli.command else {
            panic!("fetch-example");
        };
        assert_eq!(args.name, "relion-tutorial");
        assert_eq!(args.dest, PathBuf::from("/scratch/examples"));
        let cli = Cli::parse_from([
            "neurodesk-compute",
            "fetch-image",
            "relion",
            "--dest",
            "/shared/images",
        ]);
        let Some(Command::FetchImage(args)) = cli.command else {
            panic!("fetch-image");
        };
        assert_eq!(args.name, "relion");
        assert_eq!(args.dest, PathBuf::from("/shared/images"));
    }

    #[test]
    fn default_listen_depends_on_tls_mode_and_help_explains_it() {
        use clap::CommandFactory;

        let https = Cli::parse_from(["neurodesk-compute", "serve"]);
        let Some(Command::Serve(https_args)) = https.command else {
            panic!("serve");
        };
        assert_eq!(https_args.listen(), "0.0.0.0:8765");

        let insecure = Cli::parse_from(["neurodesk-compute", "serve", "--insecure-http"]);
        let Some(Command::Serve(insecure_args)) = insecure.command else {
            panic!("serve");
        };
        assert_eq!(insecure_args.listen(), "127.0.0.1:8765");

        let explicit = Cli::parse_from([
            "neurodesk-compute",
            "serve",
            "--insecure-http",
            "--listen",
            "[::1]:9123",
        ]);
        let Some(Command::Serve(explicit_args)) = explicit.command else {
            panic!("serve");
        };
        assert_eq!(explicit_args.listen(), "[::1]:9123");

        let help = Cli::command().render_help().to_string();
        assert!(help.contains("0.0.0.0:8765"), "{help}");
        assert!(help.contains("127.0.0.1:8765"), "{help}");
        assert!(help.contains("--insecure-http"), "{help}");
    }

    #[test]
    fn listening_urls_and_tunnel_line_match_loopback_and_cryo_em_rules() {
        let mut config = ServeConfig::simulated(PathBuf::from("/nonexistent"), "token");
        config.listen = "localhost:9123".to_string();
        let v4: std::net::SocketAddr = "127.0.0.1:9123".parse().unwrap();
        let v6: std::net::SocketAddr = "[::1]:9123".parse().unwrap();
        assert_eq!(listening_urls(&config, v4), vec!["http://127.0.0.1:9123"]);
        assert_eq!(listening_urls(&config, v6), vec!["http://[::1]:9123"]);
        assert_eq!(
            insecure_tunnel_line(v4, false).as_deref(),
            Some("tunnel:    ssh -N -L 9123:127.0.0.1:9123 <user>@<this server>")
        );
        assert_eq!(
            insecure_tunnel_line(v6, false).as_deref(),
            Some("tunnel:    ssh -N -L '9123:[::1]:9123' <user>@<this server>")
        );
        // cryo-em prints its own tunnel command in next_steps and must not duplicate it.
        assert_eq!(insecure_tunnel_line(v4, true), None);

        config.tls = TlsMode::SelfSigned;
        config.listen = "localhost:9123".to_string();
        assert_eq!(listening_urls(&config, v4), vec!["https://127.0.0.1:9123"]);
        assert_eq!(listening_urls(&config, v6), vec!["https://[::1]:9123"]);

        config.listen = "0.0.0.0:8765".to_string();
        let https_urls = listening_urls(&config, "0.0.0.0:8765".parse().unwrap());
        assert!(
            https_urls.contains(&"https://127.0.0.1:8765".to_string()),
            "{https_urls:?}"
        );
    }
}
