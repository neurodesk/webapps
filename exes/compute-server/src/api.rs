//! The `/api/v1` routes.

use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::multipart::{Multipart, MultipartRejection};
use axum::extract::{DefaultBodyLimit, Extension, Path, Request, State};
use axum::http::header::{
    HeaderName, HeaderValue, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE,
};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::Stream;
use rand::RngCore;
use serde_json::{json, Value};
use tokio_util::io::ReaderStream;

use crate::auth::{self, Credential, Owner};
use crate::config::ServeConfig;
use crate::cors::{self, CorsPolicy};
use crate::gpu::GpuInfo;
use crate::jobs::{DeleteError, Event, JobStore, OutputError, SubmitError};
use crate::tools::{self, Tool};

mod hpc;
mod pacs;
pub(crate) mod unread;
mod uploads;

/// Maximum size of the `spec` part.
pub const MAX_SPEC_BYTES: usize = 1024 * 1024;

/// Shared state of all handlers.
#[derive(Clone)]
pub struct AppState {
    /// Server configuration.
    pub config: Arc<ServeConfig>,
    /// Live pairing code (updated atomically on `pacs rotate-pairing-code`).
    pub pairing_token: Arc<std::sync::RwLock<String>>,
    /// Sliding window of failed `POST /api/v1/pair` timestamps for brute-force throttling.
    pub pair_failures: Arc<std::sync::Mutex<Vec<std::time::Instant>>>,
    /// The job store.
    pub store: Arc<JobStore>,
    /// Registered tools.
    pub tools: Arc<Vec<Arc<dyn Tool>>>,
    pub sessions: Arc<auth::Sessions>,
    pub submissions: Arc<SubmissionLocks>,
    pub pacs: Option<Arc<crate::pacs::store::PacsStore>>,
}

/// An API error with the protocol's JSON shape.
#[derive(Debug, Clone)]
pub struct ApiError {
    /// HTTP status.
    pub status: StatusCode,
    /// Protocol error code.
    pub code: &'static str,
    /// Message.
    pub message: String,
}

impl ApiError {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> ApiError {
        ApiError {
            status,
            code,
            message: message.into(),
        }
    }

    /// `400 invalid-spec`.
    pub fn invalid_spec(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::BAD_REQUEST, "invalid-spec", message)
    }

    /// `400 too-many-results`.
    pub fn too_many_results(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::BAD_REQUEST, "too-many-results", message)
    }

    /// `401 unauthorized`.
    pub fn unauthorized(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", message)
    }

    /// `403 forbidden`.
    pub fn forbidden(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::FORBIDDEN, "forbidden", message)
    }

    /// `404 not-found`.
    pub fn not_found(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::NOT_FOUND, "not-found", message)
    }

    /// `409 conflict` for an incompatible retry or premature deletion.
    pub fn conflict(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::CONFLICT, "conflict", message)
    }

    /// `409 profile-changed`.
    pub fn profile_changed(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::CONFLICT, "profile-changed", message)
    }

    /// `409 transfer-paused`.
    pub fn transfer_paused(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::CONFLICT, "transfer-paused", message)
    }

    /// `410 expired`.
    pub fn expired(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::GONE, "expired", message)
    }

    /// `413 too-large`.
    pub fn too_large(message: impl Into<String>) -> ApiError {
        ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "too-large", message)
    }

    /// `503 runner-unavailable`.
    pub fn runner_unavailable(message: impl Into<String>) -> ApiError {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "runner-unavailable",
            message,
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({ "error": { "code": self.code, "message": self.message } });
        (self.status, Json(body)).into_response()
    }
}

/// Builds the `/api/v1` router (to be nested under that prefix).
pub fn router(state: AppState) -> Router {
    let policy = CorsPolicy {
        extra: state.config.allow_origins.clone(),
        strict_origins: state.config.strict_origins,
        scheme: state.config.scheme(),
    };
    let max_body = usize::try_from(state.config.max_upload_bytes).unwrap_or(usize::MAX);
    let protected = Router::new()
        .route(
            "/jobs",
            get(list_jobs)
                .post(create_job)
                .layer(DefaultBodyLimit::max(max_body)),
        )
        .route("/session", axum::routing::delete(revoke_session))
        .route("/jobs/{id}/cancel", post(cancel_job))
        .route("/jobs/{id}", get(get_job).delete(delete_job))
        .route("/jobs/{id}/events", get(job_events))
        .route("/jobs/{id}/outputs/{*name}", get(job_output))
        .route(
            "/projects",
            get(hpc::list_projects).post(hpc::create_project),
        )
        .route(
            "/projects/{id}",
            get(hpc::get_project).delete(hpc::delete_project),
        )
        .route("/roots", get(hpc::list_roots))
        .route("/roots/{root}/entries", get(hpc::list_entries))
        .route("/dicom/searches", post(pacs::create_search))
        .route(
            "/dicom/searches/{id}",
            axum::routing::delete(pacs::delete_search),
        )
        .route("/dicom/retrievals", post(pacs::create_retrieval))
        .route(
            "/dicom/retrievals/{id}",
            get(pacs::get_retrieval).delete(pacs::delete_retrieval),
        )
        .route(
            "/dicom/retrievals/{id}/instances/{object_id}",
            get(pacs::get_retrieval_instance),
        )
        .route("/dicom/exports", post(pacs::create_export))
        .route(
            "/dicom/exports/{id}",
            axum::routing::delete(pacs::delete_export),
        )
        .route(
            "/dicom/exports/{id}/objects/{slot}",
            post(pacs::upload_export_object).layer(DefaultBodyLimit::disable()),
        )
        .route("/dicom/exports/{id}/seal", post(pacs::seal_export))
        .route("/dicom/transfers", post(pacs::create_transfer))
        .route("/dicom/transfers/{id}", get(pacs::get_transfer))
        .route("/dicom/transfers/{id}/events", get(pacs::transfer_events))
        .route("/dicom/transfers/{id}/cancel", post(pacs::cancel_transfer))
        .route("/dicom/transfers/{id}/retry", post(pacs::retry_transfer))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            auth::require_token,
        ));
    Router::new()
        .route("/info", get(info))
        .route("/pair", post(pair))
        .merge(protected)
        .fallback(api_not_found)
        .layer(middleware::from_fn_with_state(policy, cors::cors))
        .layer(middleware::from_fn(no_store))
        .with_state(state)
}

async fn api_not_found() -> ApiError {
    ApiError::not_found("no such endpoint")
}

/// Adds `Cache-Control: no-store` to every API response.
async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn info(State(state): State<AppState>, request: Request) -> Result<Json<Value>, ApiError> {
    let mut body = json!({
        "service": crate::SERVICE_NAME,
        "version": crate::VERSION,
        "protocol": crate::PROTOCOL_VERSION,
        "auth": "pairing",
    });
    // Without a valid token the probe stays anonymous; a wrong token is not
    // rejected here so that the capability probe never needs credentials.
    let presented = auth::presented_token(&request);
    let authenticated_owner = presented
        .as_deref()
        .and_then(|token| state.sessions.authenticate(token));
    let Some(owner) = authenticated_owner else {
        return Ok(Json(body));
    };
    let shown = |gpu: GpuInfo| json!({ "available": gpu.offered(), "name": gpu.name });
    let tools: Vec<Value> = state
        .tools
        .iter()
        .map(|tool| {
            let mut entry = json!({
                "id": tool.id(),
                "version": tool.version(),
                "image": tool.pinned_image().unwrap_or(&state.config.image),
                "gpuRequired": tool.uses_gpu(),
                "gpuOptional": tool.gpu_optional(),
                "commands": tool.commands(),
            });
            if let Some(warning) = state.config.startup_warning {
                entry["startupWarning"] = json!(warning);
            }
            if tool.uses_gpu() || tool.gpu_optional() {
                entry["gpu"] = shown(state.config.gpu.info(tool.pinned_image()));
            }
            entry
        })
        .collect();
    let gpu = shown(state.config.gpu.summary());
    let config = &state.config;
    if let Some(object) = body.as_object_mut() {
        object.insert("simulated".to_string(), json!(state.store.simulated()));
        object.insert("runner".to_string(), json!(config.runner.id()));
        object.insert("cpu".to_string(), json!(config.cpu));
        object.insert("gpu".to_string(), gpu);
        object.insert("tools".to_string(), Value::Array(tools));
        object.insert(
            "limits".to_string(),
            json!({
                "maxUploadBytes": config.max_upload_bytes,
                "maxFiles": config.max_files,
                "maxDownloadBytes": config.max_download_bytes,
            }),
        );
        object.insert("ownership".to_string(), json!(config.ownership()));
        object.insert("features".to_string(), json!(config.features()));
        if config.has_feature("dataRoots") {
            object.insert("dataRoots".to_string(), hpc::roots_json(config));
        }
        if config.has_feature("projects") {
            let profiles: Vec<Value> = config
                .profiles
                .list()
                .iter()
                .map(|profile| json!({ "name": profile.name, "summary": profile.summary() }))
                .collect();
            object.insert("profiles".to_string(), Value::Array(profiles));
        }
        if let (Some(pacs), Some(token)) = (&state.pacs, presented.as_deref()) {
            if let Some(dicom) = pacs.info_for_owner(&owner, token) {
                object.insert("dicom".to_string(), dicom);
            }
        }
    }
    Ok(Json(body))
}

/// Random 128-bit job id in hex.
pub fn new_job_id() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn valid_part_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.'
        })
}

pub(crate) fn multipart_error(error: axum::extract::multipart::MultipartError) -> ApiError {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        ApiError::too_large("request body exceeds maxUploadBytes")
    } else {
        ApiError::invalid_spec(format!("malformed multipart body: {}", error.body_text()))
    }
}

async fn create_job(
    State(state): State<AppState>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let owner = request
        .extensions()
        .get::<Owner>()
        .ok_or_else(|| ApiError::unauthorized("missing identity"))?
        .0
        .clone();
    let key = request
        .headers()
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .ok_or_else(|| ApiError::invalid_spec("Idempotency-Key is required (1 to 128 characters)"))?
        .to_owned();
    state
        .store
        .runner_health()
        .map_err(ApiError::runner_unavailable)?;
    // Only duplicate attempts share an upload lock.
    let submission = state.submissions.for_key(&owner, &key);
    let _submission = submission.lock().await;
    if let Some(length) = request
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
    {
        if length > state.config.max_upload_bytes {
            return Err(ApiError::too_large("request body exceeds maxUploadBytes"));
        }
    }
    let multipart = Multipart::from_request(request, &state)
        .await
        .map_err(|error: MultipartRejection| ApiError::invalid_spec(error.body_text()))?;

    let id = new_job_id();
    let job_dir = state.config.data_dir.join("jobs").join(&id);
    let mut upload = PendingUpload(Some(job_dir.clone()));
    let in_dir = job_dir.join("in");
    tokio::fs::create_dir_all(&in_dir).await.map_err(|error| {
        ApiError::runner_unavailable(format!("cannot create job directory: {error}"))
    })?;

    let result = uploads::receive_job(&state, multipart, &in_dir).await;
    let (tool, mut validated, fingerprint) = match result {
        Ok(ok) => ok,
        Err(error) => {
            let _ = tokio::fs::remove_dir_all(&job_dir).await;
            return Err(error);
        }
    };
    if let Some(view) = state.store.receipt(&owner, &key) {
        if state.store.fingerprint(&view.id).as_deref() != Some(&fingerprint) {
            return Err(ApiError::conflict(
                "Idempotency-Key already identifies different inputs or settings",
            ));
        }
        return Ok((
            StatusCode::ACCEPTED,
            Json(json!({ "id": view.id, "status": view.status, "position": view.position })),
        ));
    }
    // After the receipt, so that retrying an accepted key still returns its
    // job, and with the body read, so that every client sees the message.
    if tool.uses_gpu() || tool.gpu_optional() {
        let gpu = state.config.gpu.settled(tool.pinned_image()).await;
        if let Some(message) = tools::gpu_refusal(tool.as_ref(), &gpu) {
            return Err(ApiError::runner_unavailable(message));
        }
    }
    uploads::resolve_project(&state, tool.as_ref(), &mut validated).await?;
    if matches!(tool.layout(), tools::Layout::Files(_)) {
        tokio::fs::create_dir_all(job_dir.join("out"))
            .await
            .map_err(|error| {
                ApiError::runner_unavailable(format!("cannot create job directory: {error}"))
            })?;
    }
    #[cfg(unix)]
    for directory in [&in_dir, &job_dir, &state.config.data_dir.join("jobs")] {
        std::fs::File::open(directory)
            .and_then(|file| file.sync_all())
            .map_err(|error| ApiError::runner_unavailable(error.to_string()))?;
    }
    let position = state
        .store
        .submit(
            crate::jobs::SubmissionIdentity {
                owner,
                key,
                fingerprint,
            },
            id.clone(),
            tool,
            validated,
            job_dir,
        )
        .map_err(|error| match error {
            SubmitError::Invalid(message) => ApiError::invalid_spec(message),
            SubmitError::Unavailable(error) => ApiError::runner_unavailable(error.to_string()),
        })?;
    upload.0 = None;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "id": id, "status": "queued", "position": position })),
    ))
}

use axum::extract::FromRequest;

async fn get_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
) -> Result<Json<Value>, ApiError> {
    require_owner(&state, &id, &owner)?;
    let view = state
        .store
        .view(&id)
        .ok_or_else(|| ApiError::not_found("no such job"))?;
    let value = serde_json::to_value(view)
        .map_err(|error| ApiError::runner_unavailable(error.to_string()))?;
    Ok(Json(value))
}

async fn delete_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
) -> Result<StatusCode, ApiError> {
    require_owner(&state, &id, &owner)?;
    state.store.delete(&id).await.map_err(delete_error)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Maps a refused deletion to its protocol error.
pub fn delete_error(error: DeleteError) -> ApiError {
    match error {
        DeleteError::NotFound => ApiError::not_found("no such job"),
        DeleteError::Conflict(message) => ApiError::conflict(message),
        DeleteError::Storage => ApiError::runner_unavailable("cannot record the deletion"),
    }
}

fn sse_event(event: &Event) -> SseEvent {
    let data = serde_json::to_string(&event.data()).unwrap_or_else(|_| "null".to_string());
    SseEvent::default().event(event.name()).data(data)
}

async fn job_events(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, ApiError> {
    require_owner(&state, &id, &owner)?;
    let (replay, mut receiver) = state
        .store
        .subscribe(&id)
        .ok_or_else(|| ApiError::not_found("no such job"))?;
    let stream = async_stream::stream! {
        let mut finished = false;
        for event in replay {
            if matches!(event, Event::Done(_)) {
                finished = true;
            }
            yield Ok::<SseEvent, Infallible>(sse_event(&event));
        }
        while !finished {
            match receiver.recv().await {
                Ok(event) => {
                    if matches!(event, Event::Done(_)) {
                        finished = true;
                    }
                    yield Ok(sse_event(&event));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    let Some((catch_up, fresh)) = state.store.resync(&id) else {
                        break;
                    };
                    receiver = fresh;
                    for event in catch_up {
                        if matches!(event, Event::Done(_)) {
                            finished = true;
                        }
                        yield Ok(sse_event(&event));
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    ))
}

async fn job_output(
    State(state): State<AppState>,
    Path((id, name)): Path<(String, String)>,
    Extension(Owner(owner)): Extension<Owner>,
) -> Result<Response, ApiError> {
    require_owner(&state, &id, &owner)?;
    let file = state
        .store
        .output(&id, &name)
        .map_err(|error| match error {
            OutputError::NotFound => ApiError::not_found("no such output"),
            OutputError::TooLarge => {
                ApiError::too_large("output exceeds maxDownloadBytes; it stays on the server")
            }
        })?;
    serve_file(file.path, &file.content_type, &file.file_name).await
}

async fn serve_file(path: PathBuf, content_type: &str, name: &str) -> Result<Response, ApiError> {
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| ApiError::not_found("no such output"))?;
    let length = file
        .metadata()
        .await
        .map(|metadata| metadata.len())
        .map_err(|_| ApiError::not_found("no such output"))?;
    let body = Body::from_stream(ReaderStream::new(file));
    let mut response = Response::new(body);
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(content_type) {
        headers.insert(CONTENT_TYPE, value);
    }
    headers.insert(CONTENT_LENGTH, HeaderValue::from(length));
    let name = name.replace(['"', '\\'], "_");
    if let Ok(value) = HeaderValue::from_str(&format!("attachment; filename=\"{name}\"")) {
        headers.insert(CONTENT_DISPOSITION, value);
    }
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

const PAIR_RATE_WINDOW: std::time::Duration = std::time::Duration::from_secs(60);
const PAIR_MAX_FAILURES_PER_WINDOW: usize = 20;

async fn pair(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let now = std::time::Instant::now();
    {
        let mut failures = state
            .pair_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        failures.retain(|ts| now.duration_since(*ts) < PAIR_RATE_WINDOW);
        if failures.len() >= PAIR_MAX_FAILURES_PER_WINDOW {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "rate-limited",
                "too many failed pairing attempts; retry later",
            ));
        }
    }
    let code = body.get("code").and_then(Value::as_str).unwrap_or("");
    let expected = state
        .pairing_token
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if !auth::constant_time_eq(code, &expected) {
        let mut failures = state
            .pair_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        failures.push(now);
        return Err(ApiError::unauthorized("invalid pairing code"));
    }
    if let Ok(mut failures) = state.pair_failures.lock() {
        failures.clear();
    }
    let (token, client_id) = state
        .sessions
        .pair()
        .map_err(|error| ApiError::runner_unavailable(error.to_string()))?;
    Ok(Json(json!({ "token": token, "clientId": client_id })))
}

async fn revoke_session(
    State(state): State<AppState>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<StatusCode, ApiError> {
    let revoked_owner = state
        .sessions
        .revoke(&token)
        .map_err(|error| ApiError::runner_unavailable(error.to_string()))?;
    if let (Some(pacs), Some(owner)) = (&state.pacs, revoked_owner) {
        pacs.on_owner_disconnected(&owner);
    }
    Ok(StatusCode::NO_CONTENT)
}

fn require_owner(state: &AppState, id: &str, owner: &str) -> Result<(), ApiError> {
    if state.store.owned(id, owner) {
        Ok(())
    } else {
        Err(ApiError::not_found("no such job"))
    }
}

async fn list_jobs(
    State(state): State<AppState>,
    Extension(Owner(owner)): Extension<Owner>,
) -> Json<Value> {
    Json(json!({ "jobs": state.store.list(&owner) }))
}

async fn cancel_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
) -> Result<Json<Value>, ApiError> {
    require_owner(&state, &id, &owner)?;
    state
        .store
        .cancel(&id)
        .map_err(|error| ApiError::runner_unavailable(error.to_string()))?;
    Ok(Json(json!(state.store.view(&id))))
}

type UploadLocks =
    std::collections::HashMap<(String, String), std::sync::Weak<tokio::sync::Mutex<()>>>;

#[derive(Default)]
pub struct SubmissionLocks {
    entries: std::sync::Mutex<UploadLocks>,
}

impl SubmissionLocks {
    pub(crate) fn for_key(&self, owner: &str, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|_, value| value.strong_count() > 0);
        let entry = entries
            .entry((owner.to_owned(), key.to_owned()))
            .or_default();
        if let Some(lock) = entry.upgrade() {
            return lock;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        *entry = Arc::downgrade(&lock);
        lock
    }
}

struct PendingUpload(Option<PathBuf>);

impl Drop for PendingUpload {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

pub(crate) fn hex_digest(digest: ring::digest::Digest) -> String {
    digest
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{RunnerKind, ServeConfig};
    use crate::jobs::{StoreOptions, SubmissionIdentity};
    use crate::profiles::Profiles;
    use crate::runner::{RunContext, RunFuture, RunOutcome, RunRequest, Runner, RunnerEvent};
    use crate::tools::{JobInputs, ValidatedJob};
    use axum::body::Body;
    use axum::http::header::AUTHORIZATION;
    use futures_util::StreamExt;
    use tokio::sync::Notify;
    use tower::ServiceExt;

    struct BurstRunner {
        started: Arc<Notify>,
        flood: Arc<Notify>,
        flooded: Arc<Notify>,
        finish: Arc<Notify>,
    }

    impl Runner for BurstRunner {
        fn kind(&self) -> RunnerKind {
            RunnerKind::Simulate
        }

        fn paths(&self, _dir: &std::path::Path) -> crate::tools::ToolPaths {
            crate::tools::ToolPaths::container()
        }

        fn run(&self, _request: RunRequest, context: RunContext) -> RunFuture {
            let started = Arc::clone(&self.started);
            let flood = Arc::clone(&self.flood);
            let flooded = Arc::clone(&self.flooded);
            let finish = Arc::clone(&self.finish);
            Box::pin(async move {
                context
                    .status
                    .report(RunnerEvent::Running { state: None })?;
                started.notify_one();
                flood.notified().await;
                for index in 0..4_200 {
                    let _ = context.lines.send(format!(
                        "000/010 sec {}~~(,_, \"> line {index}",
                        ".".repeat(index % 60)
                    ));
                }
                let _ = context
                    .lines
                    .send("2026-09-21 10:00:03 [INFO] Registration starts ...".to_string());
                flooded.notify_one();
                finish.notified().await;
                Ok(if context.cancel.is_cancelled() {
                    RunOutcome::Cancelled
                } else {
                    RunOutcome::Failed {
                        code: "tool-failed",
                        message: "done".into(),
                    }
                })
            })
        }
    }

    async fn read_sse_event(
        stream: &mut (impl Stream<Item = Result<axum::body::Bytes, axum::Error>> + Unpin),
        buffer: &mut String,
    ) -> Option<(String, Value)> {
        loop {
            if let Some(end) = buffer.find("\n\n") {
                let block = buffer[..end].to_string();
                buffer.drain(..end + 2);
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(value) = line.strip_prefix("event:") {
                        name = value.trim().to_string();
                    } else if let Some(value) = line.strip_prefix("data:") {
                        data.push_str(value.trim_start());
                    }
                }
                if !name.is_empty() {
                    return Some((name, serde_json::from_str(&data).unwrap_or(Value::Null)));
                }
                continue;
            }
            let chunk = stream.next().await?.ok()?;
            buffer.push_str(&String::from_utf8_lossy(&chunk));
        }
    }

    #[tokio::test]
    async fn lagging_sse_subscriber_resyncs_to_current_status_and_done_without_stale_backlog() {
        let dir = tempfile::tempdir().unwrap();
        let job_dir = dir.path().join("jobs/job1");
        std::fs::create_dir_all(job_dir.join("out")).unwrap();
        let started = Arc::new(Notify::new());
        let flood = Arc::new(Notify::new());
        let flooded = Arc::new(Notify::new());
        let finish = Arc::new(Notify::new());
        let runner = Arc::new(BurstRunner {
            started: Arc::clone(&started),
            flood: Arc::clone(&flood),
            flooded: Arc::clone(&flooded),
            finish: Arc::clone(&finish),
        });
        let tools = crate::tools::registry();
        let store = JobStore::new(
            runner,
            tools.clone(),
            StoreOptions {
                simulated: true,
                cpu: false,
                gpu: Arc::default(),
                retain: Duration::from_secs(3600),
                parallel: 1,
                data_dir: dir.path().to_path_buf(),
                max_download_bytes: 1024,
                profiles: Profiles::local(),
            },
        );
        store.start(Duration::from_secs(60));
        let config = Arc::new(ServeConfig::simulated(dir.path().to_path_buf(), "tok"));
        let app = crate::server::app(config, Arc::clone(&store), tools.clone()).unwrap();
        let pair_req = Request::builder()
            .method("POST")
            .uri("/api/v1/pair")
            .header(CONTENT_TYPE, "application/json")
            .header("host", "127.0.0.1:8765")
            .body(Body::from(r#"{"code":"tok"}"#))
            .unwrap();
        let pair_res = app.clone().oneshot(pair_req).await.unwrap();
        let pair_bytes = axum::body::to_bytes(pair_res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let pair_json: Value = serde_json::from_slice(&pair_bytes).unwrap();
        let token = pair_json["token"].as_str().unwrap().to_string();
        let owner = pair_json["clientId"].as_str().unwrap().to_string();

        store
            .submit(
                SubmissionIdentity {
                    owner,
                    key: "k1".into(),
                    fingerprint: "fp".into(),
                },
                "job1".into(),
                tools[0].clone(),
                ValidatedJob {
                    tool: "nesvor".into(),
                    command: "reconstruct".into(),
                    inputs: JobInputs::Nesvor { stacks: vec![] },
                    options: serde_json::Map::new(),
                    warnings: vec![],
                },
                job_dir,
            )
            .unwrap();
        started.notified().await;

        let req = Request::builder()
            .method("GET")
            .uri("/api/v1/jobs/job1/events")
            .header("host", "127.0.0.1:8765")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let mut body = res.into_body().into_data_stream();
        let mut buffer = String::new();

        // Read the initial status event, then stop reading while cancel + 5,000 lines overflow broadcast(4096).
        let (first_name, first_data) = read_sse_event(&mut body, &mut buffer).await.unwrap();
        assert_eq!(first_name, "status");
        assert_eq!(first_data["status"], "running");

        store.cancel("job1").unwrap();
        flood.notify_one();
        flooded.notified().await;
        // Wait for consume_lines to record the final progress line before polling SSE again.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while tokio::time::Instant::now() < deadline {
            if store.view("job1").unwrap().stage.as_deref() == Some("Motion correction") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            store.view("job1").unwrap().stage.as_deref(),
            Some("Motion correction")
        );

        // Next events after lag must immediately resync `cancelling` status and current progress,
        // NOT drop `cancelling` or force draining 4,000+ stale log lines.
        let mut seen_cancelling = false;
        let mut seen_progress = false;
        let mut logs_after_lag = 0usize;
        for _ in 0..10 {
            let Some((name, data)) = read_sse_event(&mut body, &mut buffer).await else {
                break;
            };
            if name == "status" && data["status"] == "cancelling" {
                seen_cancelling = true;
            } else if name == "progress" && data["stage"] == "Motion correction" {
                seen_progress = true;
            } else if name == "log" {
                logs_after_lag += 1;
            }
            if seen_cancelling && seen_progress {
                break;
            }
        }
        assert!(
            seen_cancelling,
            "lagging SSE subscriber missed cancelling status (saw {logs_after_lag} stale logs)"
        );
        assert!(
            seen_progress,
            "lagging SSE subscriber missed latest progress (saw {logs_after_lag} stale logs)"
        );

        finish.notify_one();
        let mut done_status = None;
        while let Some((name, data)) = read_sse_event(&mut body, &mut buffer).await {
            if name == "done" {
                done_status = data["status"].as_str().map(str::to_string);
                break;
            }
        }
        assert_eq!(done_status.as_deref(), Some("cancelled"));
        store.shutdown().await;
    }

    #[tokio::test]
    async fn lagging_sse_subscriber_receives_done_immediately_when_job_already_finished() {
        let dir = tempfile::tempdir().unwrap();
        let job_dir = dir.path().join("jobs/job2");
        std::fs::create_dir_all(job_dir.join("out")).unwrap();
        let started = Arc::new(Notify::new());
        let flood = Arc::new(Notify::new());
        let flooded = Arc::new(Notify::new());
        let finish = Arc::new(Notify::new());
        let runner = Arc::new(BurstRunner {
            started: Arc::clone(&started),
            flood: Arc::clone(&flood),
            flooded: Arc::clone(&flooded),
            finish: Arc::clone(&finish),
        });
        let tools = crate::tools::registry();
        let store = JobStore::new(
            runner,
            tools.clone(),
            StoreOptions {
                simulated: true,
                cpu: false,
                gpu: Arc::default(),
                retain: Duration::from_secs(3600),
                parallel: 1,
                data_dir: dir.path().to_path_buf(),
                max_download_bytes: 1024,
                profiles: Profiles::local(),
            },
        );
        store.start(Duration::from_secs(60));
        let config = Arc::new(ServeConfig::simulated(dir.path().to_path_buf(), "tok"));
        let app = crate::server::app(config, Arc::clone(&store), tools.clone()).unwrap();
        let pair_req = Request::builder()
            .method("POST")
            .uri("/api/v1/pair")
            .header(CONTENT_TYPE, "application/json")
            .header("host", "127.0.0.1:8765")
            .body(Body::from(r#"{"code":"tok"}"#))
            .unwrap();
        let pair_res = app.clone().oneshot(pair_req).await.unwrap();
        let pair_bytes = axum::body::to_bytes(pair_res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let pair_json: Value = serde_json::from_slice(&pair_bytes).unwrap();
        let token = pair_json["token"].as_str().unwrap().to_string();
        let owner = pair_json["clientId"].as_str().unwrap().to_string();

        store
            .submit(
                SubmissionIdentity {
                    owner,
                    key: "k2".into(),
                    fingerprint: "fp2".into(),
                },
                "job2".into(),
                tools[0].clone(),
                ValidatedJob {
                    tool: "nesvor".into(),
                    command: "reconstruct".into(),
                    inputs: JobInputs::Nesvor { stacks: vec![] },
                    options: serde_json::Map::new(),
                    warnings: vec![],
                },
                job_dir,
            )
            .unwrap();
        started.notified().await;

        let req = Request::builder()
            .method("GET")
            .uri("/api/v1/jobs/job2/events")
            .header("host", "127.0.0.1:8765")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        let mut body = res.into_body().into_data_stream();
        let mut buffer = String::new();
        let (first_name, _) = read_sse_event(&mut body, &mut buffer).await.unwrap();
        assert_eq!(first_name, "status");

        // Overflow broadcast(4096) and finish the job completely before reading again.
        flood.notify_one();
        flooded.notified().await;
        finish.notify_one();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while tokio::time::Instant::now() < deadline {
            if store.view("job2").unwrap().status.is_finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(store.view("job2").unwrap().status.is_finished());

        let mut events = Vec::new();
        while let Some(event) = read_sse_event(&mut body, &mut buffer).await {
            events.push(event);
            if events.len() > 20 {
                break;
            }
        }
        assert!(
            events.len() <= 4,
            "expected immediate resync + done after lag, got {} events",
            events.len()
        );
        assert_eq!(events.last().map(|(n, _)| n.as_str()), Some("done"));
        store.shutdown().await;
    }
}
