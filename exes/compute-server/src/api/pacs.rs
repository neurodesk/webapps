//! `/api/v1/dicom/*` HTTP and SSE route handlers.
//!
//! Every request validation failure (malformed JSON, wrong Content-Type,
//! invalid slot index, oversized upload) returns the v1 JSON error envelope
//! `{ "error": { "code": string, "message": string } }`.

use std::convert::Infallible;
use std::time::Duration;

use axum::extract::{Extension, Path, Request, State};
use axum::http::header::{HeaderName, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use axum::http::StatusCode;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::Response;
use axum::Json;
use futures_util::Stream;
use serde_json::Value;
use tokio_util::io::ReaderStream;

use crate::auth::{Credential, Owner};
use crate::pacs::store::TransferEvent;

use super::{ApiError, AppState};

const MAX_JSON_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_DICOM_OBJECT_BYTES: usize = 64 * 1024 * 1024;

fn require_pacs(
    state: &AppState,
) -> Result<&std::sync::Arc<crate::pacs::store::PacsStore>, ApiError> {
    state
        .pacs
        .as_ref()
        .ok_or_else(|| ApiError::not_found("no such endpoint"))
}

fn require_idempotency_key(headers: &axum::http::HeaderMap) -> Result<String, ApiError> {
    headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty() && v.len() <= 128)
        .map(ToOwned::to_owned)
        .ok_or_else(|| ApiError::invalid_spec("Idempotency-Key is required (1 to 128 characters)"))
}

async fn read_json_body(request: Request) -> Result<(axum::http::HeaderMap, Value), ApiError> {
    let (parts, body) = request.into_parts();
    let content_type = parts
        .headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !content_type.is_empty()
        && !content_type
            .to_ascii_lowercase()
            .starts_with("application/json")
    {
        return Err(ApiError::invalid_spec(
            "Content-Type must be application/json",
        ));
    }
    let bytes = axum::body::to_bytes(body, MAX_JSON_BODY_BYTES)
        .await
        .map_err(|_| ApiError::too_large("JSON request body exceeds limit"))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|e| ApiError::invalid_spec(format!("malformed JSON body: {e}")))?;
    Ok((parts.headers, value))
}

pub async fn create_search(
    State(state): State<AppState>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    pacs.require_eligible(&owner, &token)?;
    let (headers, body) = read_json_body(request).await?;
    let key = require_idempotency_key(&headers)?;
    let res = pacs.create_search(&owner, &token, &key, &body).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

pub async fn create_retrieval(
    State(state): State<AppState>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    pacs.require_eligible(&owner, &token)?;
    let (headers, body) = read_json_body(request).await?;
    let key = require_idempotency_key(&headers)?;
    let res = pacs.create_retrieval(&owner, &token, &key, &body).await?;
    Ok((StatusCode::ACCEPTED, Json(res)))
}

pub async fn get_retrieval(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<Json<Value>, ApiError> {
    let pacs = require_pacs(&state)?;
    Ok(Json(pacs.get_retrieval(&owner, &token, &id)?))
}

pub async fn get_retrieval_instance(
    State(state): State<AppState>,
    Path((id, object_id)): Path<(String, String)>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<Response, ApiError> {
    let pacs = require_pacs(&state)?;
    let (path, bytes, sha256) =
        pacs.get_retrieval_instance_path(&owner, &token, &id, &object_id)?;
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| ApiError::not_found("staged instance bytes not found"))?;
    let body = axum::body::Body::from_stream(ReaderStream::new(file));
    let mut response = Response::new(body);
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/dicom"));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(bytes));
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(v) = HeaderValue::from_str(&sha256) {
        headers.insert(HeaderName::from_static("x-content-sha256"), v);
    }
    Ok(response)
}

pub async fn create_export(
    State(state): State<AppState>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    pacs.require_eligible(&owner, &token)?;
    let (headers, body) = read_json_body(request).await?;
    let key = require_idempotency_key(&headers)?;
    let res = pacs.create_export(&owner, &token, &key, &body).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

pub async fn upload_export_object(
    State(state): State<AppState>,
    Path((id, raw_slot)): Path<(String, String)>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let pacs = require_pacs(&state)?;
    pacs.require_eligible(&owner, &token)?;
    let slot: usize = raw_slot
        .parse()
        .map_err(|_| ApiError::invalid_spec("slot must be a non-negative integer"))?;
    let (parts, body) = request.into_parts();
    let content_type = parts
        .headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !content_type.is_empty()
        && !content_type
            .to_ascii_lowercase()
            .starts_with("application/dicom")
    {
        return Err(ApiError::invalid_spec(
            "Content-Type must be application/dicom",
        ));
    }
    let limit = pacs.max_object_upload_bytes().min(MAX_DICOM_OBJECT_BYTES);
    let bytes = axum::body::to_bytes(body, limit)
        .await
        .map_err(|_| ApiError::too_large("DICOM object exceeds allowed upload/quota size"))?;
    let res = pacs.upload_export_object(&owner, &token, &id, slot, &bytes)?;
    Ok(Json(res))
}

pub async fn seal_export(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<Json<Value>, ApiError> {
    let pacs = require_pacs(&state)?;
    Ok(Json(pacs.seal_export(&owner, &token, &id)?))
}

pub async fn create_transfer(
    State(state): State<AppState>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    pacs.require_eligible(&owner, &token)?;
    let (headers, body) = read_json_body(request).await?;
    let key = require_idempotency_key(&headers)?;
    let res = pacs
        .create_delivery_transfer(&owner, &token, &key, &body)
        .await?;
    Ok((StatusCode::ACCEPTED, Json(res)))
}

pub async fn get_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<Json<Value>, ApiError> {
    let pacs = require_pacs(&state)?;
    Ok(Json(pacs.get_transfer(&owner, &token, &id)?))
}

fn sse_transfer_event(event: &TransferEvent) -> SseEvent {
    let data = serde_json::to_string(&event.data).unwrap_or_else(|_| "null".to_string());
    SseEvent::default().event(event.name).data(data)
}

pub async fn transfer_events(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, ApiError> {
    let pacs = require_pacs(&state)?;
    let (replay, mut receiver) = pacs.subscribe_transfer(&owner, &token, &id)?;
    let stream = async_stream::stream! {
        let mut finished = false;
        for event in replay {
            if event.name == "done" {
                finished = true;
            }
            yield Ok::<SseEvent, Infallible>(sse_transfer_event(&event));
        }
        while !finished {
            match receiver.recv().await {
                Ok(event) => {
                    if event.name == "done" {
                        finished = true;
                    }
                    yield Ok(sse_transfer_event(&event));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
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

pub async fn cancel_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<Json<Value>, ApiError> {
    let pacs = require_pacs(&state)?;
    Ok(Json(pacs.cancel_transfer(&owner, &token, &id)?))
}

pub async fn retry_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    pacs.require_eligible(&owner, &token)?;
    let key = require_idempotency_key(request.headers())?;
    let res = pacs.retry_transfer(&owner, &token, &id, &key).await?;
    Ok((StatusCode::ACCEPTED, Json(res)))
}

pub async fn delete_search(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    let res = pacs.delete_search(&owner, &token, &id)?;
    Ok((StatusCode::ACCEPTED, Json(res)))
}

pub async fn delete_retrieval(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    let res = pacs.delete_retrieval(&owner, &token, &id)?;
    Ok((StatusCode::ACCEPTED, Json(res)))
}

pub async fn delete_export(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Extension(Owner(owner)): Extension<Owner>,
    Extension(Credential(token)): Extension<Credential>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let pacs = require_pacs(&state)?;
    let res = pacs.delete_export(&owner, &token, &id)?;
    Ok((StatusCode::ACCEPTED, Json(res)))
}
