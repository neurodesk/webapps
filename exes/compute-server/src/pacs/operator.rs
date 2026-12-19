//! Local 0600 Unix-domain-socket operator console channel for `neurodesk-compute`.
//!
//! When `neurodesk-compute serve` is running, `neurodesk-compute pacs <action>`
//! routes through `<data-dir>/pacs-operator.sock` so grants, revocations,
//! revision authorizations, slot evidence and protected-record resolution run
//! against the live authoritative `Sessions` and `PacsStore` in the server's
//! actual ownership mode.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio_util::sync::CancellationToken;

use crate::auth::Sessions;

use super::store::{OwnerGrant, PacsStore, SlotTransferStatus};

pub const SOCKET_NAME: &str = "pacs-operator.sock";
pub const SOCKET_ENDPOINT_FILE: &str = "pacs-operator.endpoint";
pub const RUNTIME_MODE_FILE: &str = "runtime-mode.json";
const MAX_DIRECT_SOCKET_PATH_BYTES: usize = 95;
const MAX_OPERATOR_REQUEST_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeMode {
    pub single_owner: bool,
}

pub fn write_runtime_mode(data_dir: &Path, single_owner: bool) -> io::Result<()> {
    let path = data_dir.join(RUNTIME_MODE_FILE);
    let bytes = serde_json::to_vec_pretty(&RuntimeMode { single_owner })
        .map_err(|e| io::Error::other(e.to_string()))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

pub fn read_runtime_mode(data_dir: &Path) -> Option<RuntimeMode> {
    let raw = std::fs::read_to_string(data_dir.join(RUNTIME_MODE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Operator RPC request sent over `<data-dir>/pacs-operator.sock`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum OperatorRequest {
    Grant {
        grant: OwnerGrant,
    },
    RevokeOwner {
        owner: String,
        operator: String,
    },
    ListTransfers,
    AuthorizeRevision {
        transfer_id: String,
        operator: String,
        reviewed_destination: String,
    },
    RecordSlotEvidence {
        transfer_id: String,
        slot: usize,
        status: SlotTransferStatus,
        operator: String,
        note: String,
    },
    RecordViewerConfirmation {
        transfer_id: String,
        operator: String,
        viewer_product: String,
        viewer_version: String,
        patient_verified: bool,
        study_verified: bool,
        geometry_verified: bool,
        units_verified: bool,
        notes: String,
    },
    ListProtected,
    ResolveProtected {
        record_id: String,
        operator: String,
        remediation_status: String,
    },
    RotatePairingCode {
        token: String,
    },
}

/// Operator RPC response returned over `<data-dir>/pacs-operator.sock`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OperatorResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(unix)]
fn secure_fallback_socket_dir(owner_uid: u32) -> io::Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
    {
        if let Ok(meta) = std::fs::symlink_metadata(&dir) {
            if !meta.file_type().is_symlink()
                && meta.uid() == owner_uid
                && (meta.permissions().mode() & 0o077) == 0
            {
                return Ok(dir);
            }
        }
    }
    let private_dir = std::env::temp_dir().join(format!("nd-pacs-u{owner_uid}"));
    if !private_dir.exists() {
        let mut builder = std::fs::DirBuilder::new();
        builder.mode(0o700);
        match builder.create(&private_dir) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    let meta = std::fs::symlink_metadata(&private_dir)?;
    if meta.file_type().is_symlink()
        || !meta.is_dir()
        || meta.uid() != owner_uid
        || (meta.permissions().mode() & 0o077) != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "refusing insecure operator socket directory {}",
                private_dir.display()
            ),
        ));
    }
    Ok(private_dir)
}

pub fn socket_path(data_dir: &Path) -> PathBuf {
    let direct = data_dir.join(SOCKET_NAME);
    if direct.as_os_str().len() <= MAX_DIRECT_SOCKET_PATH_BYTES {
        return direct;
    }
    let canonical = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let digest = ring::digest::digest(
        &ring::digest::SHA256,
        canonical.to_string_lossy().as_bytes(),
    );
    let short: String = digest
        .as_ref()
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(owner_uid) = std::fs::metadata(data_dir).map(|m| m.uid()) {
            if let Ok(dir) = secure_fallback_socket_dir(owner_uid) {
                return dir.join(format!("op-{short}.sock"));
            }
        }
    }
    let runtime_root = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    runtime_root.join(format!("nd-pacs-{short}.sock"))
}

fn resolve_client_socket_path(data_dir: &Path) -> PathBuf {
    if let Ok(raw) = std::fs::read_to_string(data_dir.join(SOCKET_ENDPOINT_FILE)) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    socket_path(data_dir)
}

#[cfg(unix)]
pub fn start_listener(
    data_dir: &Path,
    sessions: Arc<Sessions>,
    pacs: Option<Arc<PacsStore>>,
    pairing_token: Arc<RwLock<String>>,
    shutdown: CancellationToken,
) -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use tokio::net::UnixListener;

    let endpoint_file = data_dir.join(SOCKET_ENDPOINT_FILE);
    let owner_uid = std::fs::metadata(data_dir)?.uid();
    let direct = data_dir.join(SOCKET_NAME);
    let path = if direct.as_os_str().len() <= MAX_DIRECT_SOCKET_PATH_BYTES {
        direct
    } else {
        let canonical = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
        let digest = ring::digest::digest(
            &ring::digest::SHA256,
            canonical.to_string_lossy().as_bytes(),
        );
        let short: String = digest
            .as_ref()
            .iter()
            .take(12)
            .map(|b| format!("{b:02x}"))
            .collect();
        secure_fallback_socket_dir(owner_uid)?.join(format!("op-{short}.sock"))
    };
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    std::fs::write(&endpoint_file, path.to_string_lossy().as_bytes())?;
    std::fs::set_permissions(&endpoint_file, std::fs::Permissions::from_mode(0o600))?;

    let cleanup_path = path.clone();
    let cleanup_endpoint = endpoint_file;
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    let Ok(cred) = stream.peer_cred() else { continue };
                    if cred.uid() != owner_uid {
                        tracing::warn!(peer_uid = cred.uid(), owner_uid, "rejected unauthorized operator socket peer");
                        continue;
                    }
                    let sessions = sessions.clone();
                    let pacs = pacs.clone();
                    let pairing_token = pairing_token.clone();
                    tokio::spawn(async move {
                        let (reader, mut writer) = stream.into_split();
                        let mut line = String::new();
                        let mut buf = BufReader::new(reader.take(MAX_OPERATOR_REQUEST_BYTES + 1));
                        if buf.read_line(&mut line).await.is_ok()
                            && (line.len() as u64) <= MAX_OPERATOR_REQUEST_BYTES
                            && !line.trim().is_empty()
                        {
                            let resp = match serde_json::from_str::<OperatorRequest>(line.trim()) {
                                Ok(req) => handle_request(req, &sessions, pacs.as_ref(), &pairing_token).await,
                                Err(e) => OperatorResponse {
                                    ok: false,
                                    result: None,
                                    error: Some(format!("invalid operator request: {e}")),
                                },
                            };
                            if let Ok(mut bytes) = serde_json::to_vec(&resp) {
                                bytes.push(b'\n');
                                let _ = writer.write_all(&bytes).await;
                            }
                        }
                    });
                }
            }
        }
        let _ = std::fs::remove_file(&cleanup_path);
        let _ = std::fs::remove_file(&cleanup_endpoint);
    });
    Ok(())
}

#[cfg(not(unix))]
pub fn start_listener(
    _data_dir: &Path,
    _sessions: Arc<Sessions>,
    _pacs: Option<Arc<PacsStore>>,
    _pairing_token: Arc<RwLock<String>>,
    _shutdown: CancellationToken,
) -> io::Result<()> {
    Ok(())
}

async fn handle_request(
    req: OperatorRequest,
    sessions: &Sessions,
    pacs: Option<&Arc<PacsStore>>,
    pairing_token: &RwLock<String>,
) -> OperatorResponse {
    if let OperatorRequest::RotatePairingCode { token } = req {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return OperatorResponse {
                ok: false,
                result: None,
                error: Some("pairing code must not be empty".into()),
            };
        }
        if let Ok(mut guard) = pairing_token.write() {
            *guard = trimmed.to_string();
            return OperatorResponse {
                ok: true,
                result: Some(json!({ "status": "rotated" })),
                error: None,
            };
        }
        return OperatorResponse {
            ok: false,
            result: None,
            error: Some("pairing token lock poisoned".into()),
        };
    }
    let Some(store) = pacs else {
        return OperatorResponse {
            ok: false,
            result: None,
            error: Some("PACS gateway is not enabled on the running server".into()),
        };
    };
    let result: Result<Value, String> = match req {
        OperatorRequest::Grant { grant } => {
            if !sessions.is_pairing_mode() {
                Err("cannot grant PACS access while server is running in single-owner mode".into())
            } else {
                store
                    .grant_owner(grant)
                    .map(|()| json!({ "status": "granted" }))
                    .map_err(|e| e.message)
            }
        }
        OperatorRequest::RevokeOwner { owner, operator } => {
            match store.revoke_owner(&owner, &operator) {
                Ok(()) => {
                    store.run_cleanups().await;
                    Ok(json!({ "status": "revoked" }))
                }
                Err(e) => Err(e.message),
            }
        }
        OperatorRequest::ListTransfers => Ok(Value::Array(store.list_all_transfers())),
        OperatorRequest::AuthorizeRevision {
            transfer_id,
            operator,
            reviewed_destination,
        } => {
            if !sessions.is_pairing_mode() {
                Err(
                    "cannot resume PACS delivery while server is running in single-owner mode"
                        .into(),
                )
            } else {
                store
                    .authorize_revision(&transfer_id, &operator, &reviewed_destination)
                    .map_err(|e| e.message)
            }
        }
        OperatorRequest::RecordSlotEvidence {
            transfer_id,
            slot,
            status,
            operator,
            note,
        } => store
            .record_slot_evidence(&transfer_id, slot, status, &operator, &note)
            .map_err(|e| e.message),
        OperatorRequest::RecordViewerConfirmation {
            transfer_id,
            operator,
            viewer_product,
            viewer_version,
            patient_verified,
            study_verified,
            geometry_verified,
            units_verified,
            notes,
        } => store
            .record_viewer_confirmation(
                &transfer_id,
                &operator,
                &viewer_product,
                &viewer_version,
                patient_verified,
                study_verified,
                geometry_verified,
                units_verified,
                &notes,
            )
            .map_err(|e| e.message),
        OperatorRequest::ListProtected => {
            serde_json::to_value(store.protected_deliveries()).map_err(|e| e.to_string())
        }
        OperatorRequest::ResolveProtected {
            record_id,
            operator,
            remediation_status,
        } => store
            .resolve_protected_delivery(&record_id, &operator, &remediation_status)
            .map_err(|e| e.message),
        OperatorRequest::RotatePairingCode { .. } => unreachable!(),
    };
    match result {
        Ok(val) => OperatorResponse {
            ok: true,
            result: Some(val),
            error: None,
        },
        Err(msg) => OperatorResponse {
            ok: false,
            result: None,
            error: Some(msg),
        },
    }
}

/// Attempts to send an operator request to a running server via `<data-dir>/pacs-operator.sock`.
/// Returns `Ok(None)` if no live server socket is listening.
#[cfg(unix)]
pub async fn try_send(
    data_dir: &Path,
    request: &OperatorRequest,
) -> Result<Option<OperatorResponse>, String> {
    use tokio::net::UnixStream;

    let path = resolve_client_socket_path(data_dir);
    if !path.exists() {
        return Ok(None);
    }
    let stream = match UnixStream::connect(&path).await {
        Ok(s) => s,
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(None);
        }
        Err(e) => return Err(format!("failed to connect to operator socket: {e}")),
    };
    let (reader, mut writer) = stream.into_split();
    let mut payload = serde_json::to_vec(request).map_err(|e| e.to_string())?;
    payload.push(b'\n');
    writer
        .write_all(&payload)
        .await
        .map_err(|e| format!("failed to write operator request: {e}"))?;
    let mut line = String::new();
    let mut buf = BufReader::new(reader);
    buf.read_line(&mut line)
        .await
        .map_err(|e| format!("failed to read operator response: {e}"))?;
    let resp: OperatorResponse =
        serde_json::from_str(line.trim()).map_err(|e| format!("invalid operator response: {e}"))?;
    Ok(Some(resp))
}

#[cfg(not(unix))]
pub async fn try_send(
    _data_dir: &Path,
    _request: &OperatorRequest,
) -> Result<Option<OperatorResponse>, String> {
    Ok(None)
}
