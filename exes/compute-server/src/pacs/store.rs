//! Durable state, authorization grants, dedicated transfer worker queue,
//! ref-counted staging blobs, protected delivery records, cleanup queue and
//! audit log for the paired PACS gateway.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::api::{hex_digest, new_job_id, ApiError};
use crate::auth::Sessions;

use super::adapter::{
    MemoryPacs, NodeAdapter, RemoteSeriesSummary, RemoteStudySummary, SearchFilters,
    StoreSlotOutcome,
};
use super::config::{PacsConfig, PacsNodeConfig, PacsOperation};
use super::dicom::{
    is_allowed_derived_mr_tag, new_dicom_uid, parse_dicom, FrameGeometry, OriginalAttributes,
};

/// Study-level access restriction attached to an operator grant.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyScope {
    #[serde(default)]
    pub allow_all_studies: bool,
    #[serde(default)]
    pub patient_ids: Vec<String>,
    #[serde(default)]
    pub study_instance_uids: Vec<String>,
    #[serde(default)]
    pub modalities: Vec<String>,
}

impl StudyScope {
    pub fn allows_study(&self, study: &RemoteStudySummary) -> bool {
        if self.allow_all_studies {
            return true;
        }
        let patient_ok =
            self.patient_ids.is_empty() || self.patient_ids.iter().any(|p| p == &study.patient_id);
        let study_ok = self.study_instance_uids.is_empty()
            || self
                .study_instance_uids
                .iter()
                .any(|u| u == &study.study_instance_uid);
        let mod_ok = self.modalities.is_empty()
            || study.series.iter().any(|s| {
                self.modalities
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case(&s.modality))
            });
        let has_any_constraint = !self.patient_ids.is_empty()
            || !self.study_instance_uids.is_empty()
            || !self.modalities.is_empty();
        has_any_constraint && patient_ok && study_ok && mod_ok
    }

    pub fn allows_query(&self, filters: &SearchFilters) -> bool {
        if self.allow_all_studies {
            return true;
        }
        let has_any_constraint = !self.patient_ids.is_empty()
            || !self.study_instance_uids.is_empty()
            || !self.modalities.is_empty();
        if !has_any_constraint {
            return false;
        }
        if let Some(pid) = filters
            .patient_id
            .as_deref()
            .filter(|s| !s.is_empty() && !s.contains('*') && !s.contains('?'))
        {
            if !self.patient_ids.is_empty() && !self.patient_ids.iter().any(|p| p == pid) {
                return false;
            }
        }
        if let Some(suid) = filters
            .study_instance_uid
            .as_deref()
            .filter(|s| !s.is_empty() && !s.contains('*') && !s.contains('?'))
        {
            if !self.study_instance_uids.is_empty()
                && !self.study_instance_uids.iter().any(|u| u == suid)
            {
                return false;
            }
        }
        true
    }
}

/// Operator grant authorizing one isolated paired owner on one destination node.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerGrant {
    pub owner: String,
    pub principal: String,
    pub node_id: String,
    pub operations: Vec<PacsOperation>,
    #[serde(default)]
    pub output_families: Vec<String>,
    pub study_scope: StudyScope,
    pub granted_at: String,
    pub granted_by: String,
}

/// Opaque series handle inside a persisted search result.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSeriesEntry {
    pub series_id: String,
    pub series_instance_uid: String,
    pub modality: String,
    pub series_description: String,
    pub series_number: Option<i32>,
    pub instance_count: usize,
}

/// Opaque study handle inside a persisted search result.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchStudyEntry {
    pub study_handle: String,
    pub study_instance_uid: String,
    pub patient_id: String,
    pub issuer_of_patient_id: String,
    pub original_attributes: OriginalAttributes,
    pub study_date: String,
    pub study_description: String,
    pub series: Vec<SearchSeriesEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchRecord {
    search_id: String,
    owner: String,
    node_id: String,
    profile_revision: String,
    created_at: String,
    expires_at: String,
    studies: Vec<SearchStudyEntry>,
    deleted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RetrievalStatus {
    Queued,
    Receiving,
    Validating,
    Ready,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievedObjectRecord {
    pub object_id: String,
    pub bytes: u64,
    pub sha256: String,
    pub series_instance_uid: String,
    pub sop_class_uid: String,
    pub sop_instance_uid: String,
    pub frame_of_reference_uid: String,
    pub transfer_syntax_uid: String,
    pub frames: Vec<FrameGeometry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter_local_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalInputRecord {
    pub role: String,
    pub series_instance_uid: String,
    pub expected_sop_instance_uids: Vec<String>,
    pub received_sop_instance_uids: Vec<String>,
    pub objects: Vec<RetrievedObjectRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetrievalRecord {
    retrieval_id: String,
    transfer_id: String,
    owner: String,
    principal: String,
    node_id: String,
    profile_revision: String,
    destination_identity: String,
    patient_id: String,
    issuer_of_patient_id: String,
    study_instance_uid: String,
    original_attributes: OriginalAttributes,
    status: RetrievalStatus,
    created_at: String,
    expires_at: String,
    inputs: Vec<RetrievalInputRecord>,
    manifest_digest: Option<String>,
    error: Option<ErrorDetail>,
    deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorDetail {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportStatus {
    Staging,
    Sealed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportSlotRecord {
    slot: usize,
    sop_instance_uid: String,
    sha256: Option<String>,
    bytes: u64,
    sop_class_uid: Option<String>,
    transfer_syntax_uid: Option<String>,
    source_image_sop_uids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRecord {
    export_id: String,
    retrieval_id: String,
    owner: String,
    principal: String,
    node_id: String,
    profile_revision: String,
    destination_identity: String,
    family: String,
    method: Value,
    result_digest: String,
    mapping: Value,
    natural_key_digest: String,
    source_inventory_digest: String,
    request_key_digest: String,
    series_instance_uid: String,
    status: ExportStatus,
    slots: Vec<ExportSlotRecord>,
    manifest_digest: Option<String>,
    transfer_id: Option<String>,
    created_at: String,
    expires_at: String,
    deleted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferDirection {
    Retrieval,
    Delivery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferState {
    Queued,
    Receiving,
    Validating,
    Ready,
    Sending,
    Reconciling,
    Paused,
    Accepted,
    Partial,
    Cancelled,
    Failed,
    Unknown,
}

impl TransferState {
    pub fn is_terminal_or_paused(self) -> bool {
        matches!(
            self,
            TransferState::Ready
                | TransferState::Paused
                | TransferState::Accepted
                | TransferState::Partial
                | TransferState::Cancelled
                | TransferState::Failed
                | TransferState::Unknown
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotTransferStatus {
    Unsent,
    Accepted,
    AcceptedWithWarning,
    Rejected,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferObjectRecord {
    pub slot: usize,
    pub sop_instance_uid: String,
    pub status: SlotTransferStatus,
    pub dispatch_intent_persisted: bool,
    pub adapter_operation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter_local_id: Option<String>,
    pub warning: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationRecord {
    pub query: Option<Value>,
    pub read_back: Option<Value>,
    pub commitment: Option<Value>,
    pub viewer: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionAuthorization {
    pub manifest_digest: String,
    pub profile_revision: String,
    pub operator: String,
    pub authorized_at: String,
    pub reviewed_destination: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferRecord {
    transfer_id: String,
    owner: String,
    principal: String,
    direction: TransferDirection,
    resource_id: String,
    node_id: String,
    profile_revision: String,
    state: TransferState,
    sequence: u64,
    created_at: String,
    expires_at: String,
    cancellation_requested: bool,
    objects: Vec<TransferObjectRecord>,
    aggregate_receipt: Option<Value>,
    verification: VerificationRecord,
    warnings: Vec<String>,
    error: Option<ErrorDetail>,
    revision_authorizations: Vec<RevisionAuthorization>,
    deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdempotencyBinding {
    request_digest: String,
    resource_id: String,
    expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingCleanup {
    id: String,
    node_id: Option<String>,
    adapter_local_ids: Vec<String>,
    blob_hashes: Vec<String>,
    created_at: String,
}

/// Separate protected delivery record persisted before purging any dispatched export.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectedDeliveryRecord {
    pub id: String,
    pub owner: String,
    pub principal: String,
    pub natural_key_digest: String,
    pub source_inventory_digest: String,
    pub request_key_digest: String,
    pub destination_identity: String,
    pub family: String,
    pub series_instance_uid: String,
    pub sop_instance_uids: Vec<String>,
    pub operation_ids: Vec<String>,
    pub slots: Vec<TransferObjectRecord>,
    pub outcome: TransferState,
    pub remediation_status: String,
    pub created_at: String,
    /// `None` when unresolved or partial (never aged out automatically).
    pub prevent_until: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedState {
    searches: BTreeMap<String, SearchRecord>,
    retrievals: BTreeMap<String, RetrievalRecord>,
    exports: BTreeMap<String, ExportRecord>,
    transfers: BTreeMap<String, TransferRecord>,
    idempotency: BTreeMap<String, IdempotencyBinding>,
    pending_cleanups: Vec<PendingCleanup>,
    blob_refs: BTreeMap<String, u64>,
}

/// Broadcast SSE event for a PACS transfer.
#[derive(Debug, Clone)]
pub struct TransferEvent {
    pub name: &'static str,
    pub data: Value,
}

enum WorkItem {
    Retrieve { transfer_id: String },
    Deliver { transfer_id: String },
    Cleanup,
}

/// Durable paired PACS gateway state and worker runtime.
pub struct PacsStore {
    blobs_dir: PathBuf,
    state_path: PathBuf,
    grants_path: PathBuf,
    protected_path: PathBuf,
    audit_path: PathBuf,
    config_path: Option<PathBuf>,
    config: Mutex<PacsConfig>,
    sessions: Arc<Sessions>,
    adapters: Mutex<BTreeMap<String, NodeAdapter>>,
    memory_backends: Mutex<BTreeMap<String, Arc<MemoryPacs>>>,
    state: Mutex<PersistedState>,
    grants: Mutex<Vec<OwnerGrant>>,
    protected: Mutex<Vec<ProtectedDeliveryRecord>>,
    channels: Mutex<BTreeMap<String, broadcast::Sender<TransferEvent>>>,
    work_tx: mpsc::UnboundedSender<WorkItem>,
    shutdown: CancellationToken,
}

fn now_utc() -> DateTime<Utc> {
    Utc::now()
}

fn iso(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn parse_iso(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn is_expired(expires_at: &str) -> bool {
    parse_iso(expires_at).is_some_and(|dt| now_utc() >= dt)
}

fn sha256_bytes(data: &[u8]) -> String {
    let mut ctx = Context::new(&SHA256);
    ctx.update(data);
    hex_digest(ctx.finish())
}

fn canonical_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted = serde_json::Map::new();
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for k in keys {
                sorted.insert(k.clone(), canonical_json(&map[k]));
            }
            Value::Object(sorted)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical_json).collect()),
        other => other.clone(),
    }
}

fn sha256_json(value: &Value) -> String {
    let bytes = serde_json::to_vec(&canonical_json(value)).unwrap_or_default();
    sha256_bytes(&bytes)
}

fn has_meaningful_filter(filters: &SearchFilters) -> bool {
    let fields = [
        &filters.patient_id,
        &filters.patient_name,
        &filters.study_date,
        &filters.accession_number,
        &filters.study_instance_uid,
        &filters.study_description,
        &filters.modality,
    ];
    fields.iter().any(|field| {
        field.as_deref().is_some_and(|v| {
            v.chars()
                .any(|c| !c.is_whitespace() && c != '*' && c != '?')
        })
    })
}

impl PacsStore {
    /// Loads durable PACS state, reconciles startup mode/eligibility, and starts
    /// the dedicated PACS transfer worker queue.
    pub fn start(
        data_dir: &Path,
        config: PacsConfig,
        config_path: Option<PathBuf>,
        sessions: Arc<Sessions>,
        sweep_interval: Duration,
    ) -> std::io::Result<Arc<Self>> {
        config.validate()?;
        let dir = data_dir.join("pacs");
        let blobs_dir = dir.join("blobs");
        fs::create_dir_all(&blobs_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
            fs::set_permissions(&blobs_dir, fs::Permissions::from_mode(0o700))?;
        }
        let state_path = dir.join("state.json");
        let grants_path = dir.join("grants.json");
        let protected_path = dir.join("protected-deliveries.json");
        let audit_path = dir.join("audit.jsonl");

        let mut persisted: PersistedState = match fs::read(&state_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => PersistedState::default(),
            Err(e) => return Err(e),
        };
        let grants: Vec<OwnerGrant> = match fs::read(&grants_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        let protected: Vec<ProtectedDeliveryRecord> = match fs::read(&protected_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };

        let mut memory_backends = BTreeMap::new();
        let mut adapters = BTreeMap::new();
        for node in &config.nodes {
            let adapter = NodeAdapter::from_node(node, &mut memory_backends)
                .map_err(std::io::Error::other)?;
            adapters.insert(node.id.clone(), adapter);
        }

        // Startup reconciliation:
        // 1) In non-pairing mode or for any ineligible owner, pause ALL queued/active transfers.
        // 2) Interrupted in-flight deliveries move to `paused` (requiring reconciliation/resume,
        //    never silently re-dispatched blindly if mode/profile changed).
        let mut state_dirty = false;
        let pairing_mode = sessions.is_pairing_mode();
        for transfer in persisted.transfers.values_mut() {
            if matches!(
                transfer.state,
                TransferState::Queued
                    | TransferState::Receiving
                    | TransferState::Validating
                    | TransferState::Sending
                    | TransferState::Reconciling
            ) {
                let eligible = pairing_mode && sessions.is_archive_eligible(&transfer.owner, None);
                if !eligible || transfer.direction == TransferDirection::Delivery {
                    // Pause interrupted deliveries or any active transfer on mode/eligibility loss.
                    for obj in &mut transfer.objects {
                        if obj.dispatch_intent_persisted && obj.status == SlotTransferStatus::Unsent
                        {
                            obj.status = SlotTransferStatus::Unknown;
                            obj.error = Some(
                                "gateway restarted after persisting dispatch intent; reconcile before retry".into(),
                            );
                        }
                    }
                    transfer.state = TransferState::Paused;
                    transfer.sequence += 1;
                    state_dirty = true;
                } else if transfer.direction == TransferDirection::Retrieval {
                    transfer.state = TransferState::Failed;
                    transfer.error = Some(ErrorDetail {
                        code: "interrupted".into(),
                        message: "retrieval interrupted by gateway restart; retry to fetch missing objects".into(),
                    });
                    transfer.sequence += 1;
                    if let Some(ret) = persisted.retrievals.get_mut(&transfer.resource_id) {
                        ret.status = RetrievalStatus::Failed;
                        ret.error = transfer.error.clone();
                    }
                    state_dirty = true;
                }
            }
        }
        if state_dirty {
            crate::durable::write(&state_path, &persisted)?;
        }

        let (work_tx, mut work_rx) = mpsc::unbounded_channel();
        let shutdown = CancellationToken::new();
        let store = Arc::new(Self {
            blobs_dir,
            state_path,
            grants_path,
            protected_path,
            audit_path,
            config_path,
            config: Mutex::new(config),
            sessions,
            adapters: Mutex::new(adapters),
            memory_backends: Mutex::new(memory_backends),
            state: Mutex::new(persisted),
            grants: Mutex::new(grants),
            protected: Mutex::new(protected),
            channels: Mutex::new(BTreeMap::new()),
            work_tx,
            shutdown,
        });

        // Dedicated PACS worker loop (completely independent of JobStore!).
        let worker_store = store.clone();
        let worker_shutdown = store.shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = worker_shutdown.cancelled() => break,
                    maybe_item = work_rx.recv() => {
                        let Some(item) = maybe_item else { break };
                        let s = worker_store.clone();
                        tokio::spawn(async move {
                            match item {
                                WorkItem::Retrieve { transfer_id } => s.run_retrieval(&transfer_id).await,
                                WorkItem::Deliver { transfer_id } => s.run_delivery(&transfer_id).await,
                                WorkItem::Cleanup => s.run_cleanups().await,
                            }
                        });
                    }
                }
            }
        });

        // Periodic expiry & cleanup sweeper (runs regardless of mode).
        let sweep_store = store.clone();
        let sweep_shutdown = store.shutdown.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(sweep_interval.max(Duration::from_secs(1)));
            loop {
                tokio::select! {
                    _ = sweep_shutdown.cancelled() => break,
                    _ = interval.tick() => {
                        sweep_store.sweep_expired().await;
                        sweep_store.run_cleanups().await;
                    }
                }
            }
        });

        // Kick off any pending cleanups recovered from disk.
        let _ = store.work_tx.send(WorkItem::Cleanup);
        Ok(store)
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
    }

    /// Access an in-memory backend by node ID or memory name (for Rust tests).
    pub fn memory_backend(&self, key: &str) -> Option<Arc<MemoryPacs>> {
        self.memory_backends.lock().unwrap().get(key).cloned()
    }

    /// Updates a node's private profile revision at runtime (used in tests and reloads).
    pub fn update_node_profile_revision(
        &self,
        node_id: &str,
        new_revision: &str,
    ) -> Result<(), ApiError> {
        let mut cfg = self.config.lock().unwrap();
        let node = cfg
            .nodes
            .iter_mut()
            .find(|n| n.id == node_id)
            .ok_or_else(|| ApiError::not_found("unknown PACS node"))?;
        node.profile_revision = new_revision.to_string();
        drop(cfg);
        self.pause_active_deliveries_for_node(node_id, new_revision);
        Ok(())
    }

    fn pause_active_deliveries_for_node(&self, node_id: &str, current_revision: &str) {
        let mut to_emit = Vec::new();
        {
            let mut st = self.state.lock().unwrap();
            let mut dirty = false;
            for transfer in st.transfers.values_mut() {
                if transfer.direction == TransferDirection::Delivery
                    && transfer.node_id == node_id
                    && transfer.profile_revision != current_revision
                    && matches!(
                        transfer.state,
                        TransferState::Queued | TransferState::Sending | TransferState::Reconciling
                    )
                {
                    transfer.state = TransferState::Paused;
                    transfer.sequence += 1;
                    dirty = true;
                    to_emit.push(transfer.clone());
                }
            }
            if dirty {
                let _ = self.persist_state(&st);
            }
        }
        for t in to_emit {
            self.emit_transfer_state(&t, true);
        }
    }

    /// Halts active deliveries for an owner when their session disconnects or is revoked.
    pub fn on_owner_disconnected(&self, owner: &str) {
        let mut to_emit = Vec::new();
        {
            let mut st = self.state.lock().unwrap();
            let mut dirty = false;
            for transfer in st.transfers.values_mut() {
                if transfer.owner == owner
                    && matches!(
                        transfer.state,
                        TransferState::Queued
                            | TransferState::Receiving
                            | TransferState::Validating
                            | TransferState::Sending
                            | TransferState::Reconciling
                    )
                {
                    transfer.state = TransferState::Paused;
                    transfer.sequence += 1;
                    dirty = true;
                    to_emit.push(transfer.clone());
                }
            }
            if dirty {
                let _ = self.persist_state(&st);
            }
        }
        for t in to_emit {
            self.emit_transfer_state(&t, true);
            self.close_channel(&t.transfer_id);
        }
        let _ = self.write_audit(owner, "session-disconnect-halt", None, None, "paused", None);
    }

    fn close_channel(&self, transfer_id: &str) {
        self.channels.lock().unwrap().remove(transfer_id);
    }

    fn persist_state(&self, st: &PersistedState) -> Result<(), ApiError> {
        crate::durable::write(&self.state_path, st)
            .map_err(|e| ApiError::runner_unavailable(format!("cannot persist PACS state: {e}")))
    }

    fn persist_grants(&self, grants: &[OwnerGrant]) -> Result<(), ApiError> {
        crate::durable::write(&self.grants_path, &grants)
            .map_err(|e| ApiError::runner_unavailable(format!("cannot persist PACS grants: {e}")))
    }

    fn persist_protected(&self, records: &[ProtectedDeliveryRecord]) -> Result<(), ApiError> {
        crate::durable::write(&self.protected_path, &records).map_err(|e| {
            ApiError::runner_unavailable(format!("cannot persist protected delivery record: {e}"))
        })
    }

    fn write_audit(
        &self,
        actor: &str,
        action: &str,
        destination: Option<&str>,
        resource_id: Option<&str>,
        outcome: &str,
        protected_identifiers: Option<Value>,
    ) -> Result<(), ApiError> {
        let include_ids = self
            .config
            .lock()
            .unwrap()
            .audit
            .include_protected_identifiers;
        let mut entry = json!({
            "timestamp": iso(now_utc()),
            "actor": actor,
            "action": action,
            "destination": destination,
            "resourceId": resource_id,
            "outcome": outcome,
        });
        if include_ids {
            if let Some(ids) = protected_identifiers {
                entry
                    .as_object_mut()
                    .unwrap()
                    .insert("protectedIdentifiers".into(), ids);
            }
        }
        let mut line =
            serde_json::to_vec(&entry).map_err(|e| ApiError::runner_unavailable(e.to_string()))?;
        line.push(b'\n');
        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&self.audit_path)
            .map_err(|e| ApiError::runner_unavailable(format!("cannot open audit store: {e}")))?;
        file.write_all(&line)
            .and_then(|_| file.sync_all())
            .map_err(|e| ApiError::runner_unavailable(format!("cannot write audit store: {e}")))?;
        Ok(())
    }

    fn reload_external_files(&self) {
        if let Ok(bytes) = fs::read(&self.grants_path) {
            if let Ok(disk_grants) = serde_json::from_slice::<Vec<OwnerGrant>>(&bytes) {
                *self.grants.lock().unwrap() = disk_grants;
            }
        }
        if let Some(cfg_path) = &self.config_path {
            if let Ok(disk_cfg) = PacsConfig::load(cfg_path) {
                let mut changed_nodes = Vec::new();
                {
                    let mut cfg = self.config.lock().unwrap();
                    for new_node in &disk_cfg.nodes {
                        if let Some(old_node) = cfg.node(&new_node.id) {
                            if old_node.profile_revision != new_node.profile_revision {
                                changed_nodes
                                    .push((new_node.id.clone(), new_node.profile_revision.clone()));
                            }
                        }
                    }
                    *cfg = disk_cfg;
                }
                for (node_id, new_rev) in changed_nodes {
                    self.pause_active_deliveries_for_node(&node_id, &new_rev);
                }
            }
        }
    }

    fn node_config(&self, node_id: &str) -> Option<PacsNodeConfig> {
        self.reload_external_files();
        self.config.lock().unwrap().node(node_id).cloned()
    }

    fn adapter(&self, node_id: &str) -> Option<NodeAdapter> {
        self.adapters.lock().unwrap().get(node_id).cloned()
    }

    /// Ensures the server is in pairing mode and the caller's credential has
    /// verified one-to-one isolated pairing provenance. Returns 404 on failure.
    pub fn require_eligible(&self, owner: &str, token: &str) -> Result<(), ApiError> {
        if !self.sessions.is_archive_eligible(owner, Some(token)) {
            return Err(ApiError::not_found("no such endpoint"));
        }
        Ok(())
    }

    /// Returns the authenticated `dicom` capability block for `GET /api/v1/info`,
    /// or `None` when ineligible or ungranted.
    pub fn info_for_owner(&self, owner: &str, token: &str) -> Option<Value> {
        if !self.sessions.is_archive_eligible(owner, Some(token)) {
            return None;
        }
        self.reload_external_files();
        let cfg = self.config.lock().unwrap().clone();
        if !cfg.audit.enabled || !cfg.cleanup.enabled || cfg.limits.receiver_spool_bytes == 0 {
            return None;
        }
        let grants = self.grants.lock().unwrap().clone();
        let owner_grants: Vec<&OwnerGrant> = grants.iter().filter(|g| g.owner == owner).collect();
        if owner_grants.is_empty() {
            return None;
        }
        let mut nodes = Vec::new();
        for node in &cfg.nodes {
            let Some(grant) = owner_grants.iter().find(|g| g.node_id == node.id) else {
                continue;
            };
            let ops: Vec<&str> = node
                .operations
                .iter()
                .filter(|op| {
                    grant.operations.contains(op)
                        && (**op != PacsOperation::Store
                            || cfg.cleanup.allow_protected_delivery_records)
                })
                .map(|op| op.as_str())
                .collect();
            if ops.is_empty() {
                continue;
            }
            let families: Vec<String> = node
                .output_families
                .iter()
                .filter(|f| grant.output_families.contains(f))
                .cloned()
                .collect();
            nodes.push(json!({
                "id": node.id,
                "profileRevision": node.profile_revision,
                "operations": ops,
                "outputFamilies": families,
                "verification": node.verification,
            }));
        }
        if nodes.is_empty() {
            return None;
        }
        Some(json!({
            "version": 1,
            "nodes": nodes,
            "limits": {
                "ownerBytes": cfg.limits.owner_bytes,
                "maxInstances": cfg.limits.max_instances,
                "retentionSeconds": cfg.limits.retention_seconds,
                "searchSeconds": cfg.limits.search_seconds,
            }
        }))
    }

    /// Operator action: grant an eligible paired owner access to a node.
    pub fn grant_owner(&self, grant: OwnerGrant) -> Result<(), ApiError> {
        if !self.sessions.is_archive_eligible(&grant.owner, None) {
            return Err(ApiError::forbidden(
                "owner is ineligible for PACS grants (must be an isolated pairing-mode owner)",
            ));
        }
        let cfg = self.config.lock().unwrap();
        let node = cfg
            .node(&grant.node_id)
            .ok_or_else(|| ApiError::invalid_spec("unknown PACS node"))?;
        for op in &grant.operations {
            if !node.operations.contains(op) {
                return Err(ApiError::invalid_spec(format!(
                    "operation '{}' is not enabled on node '{}'",
                    op.as_str(),
                    node.id
                )));
            }
        }
        for fam in &grant.output_families {
            if !node.output_families.contains(fam) {
                return Err(ApiError::invalid_spec(format!(
                    "output family '{fam}' is not validated for node '{}'",
                    node.id
                )));
            }
        }
        drop(cfg);
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|g| !(g.owner == grant.owner && g.node_id == grant.node_id));
        grants.push(grant.clone());
        self.persist_grants(&grants)?;
        drop(grants);
        self.write_audit(
            &grant.granted_by,
            "grant-created",
            Some(&grant.node_id),
            Some(&grant.owner),
            "ok",
            None,
        )?;
        Ok(())
    }

    /// Operator action: revoke an owner's credentials, withdraw all grants,
    /// halt active transfers, and schedule cleanup of all staged resources.
    pub fn revoke_owner(&self, owner: &str, operator: &str) -> Result<(), ApiError> {
        self.sessions
            .revoke_owner(owner)
            .map_err(|e| ApiError::runner_unavailable(e.to_string()))?;
        {
            let mut grants = self.grants.lock().unwrap();
            grants.retain(|g| g.owner != owner);
            self.persist_grants(&grants)?;
        }
        self.on_owner_disconnected(owner);
        // Schedule deletion of all searches, retrievals, exports owned by this owner.
        let (search_ids, retrieval_ids, export_ids) = {
            let st = self.state.lock().unwrap();
            (
                st.searches
                    .values()
                    .filter(|s| s.owner == owner && !s.deleted)
                    .map(|s| s.search_id.clone())
                    .collect::<Vec<_>>(),
                st.retrievals
                    .values()
                    .filter(|r| r.owner == owner && !r.deleted)
                    .map(|r| r.retrieval_id.clone())
                    .collect::<Vec<_>>(),
                st.exports
                    .values()
                    .filter(|e| e.owner == owner && !e.deleted)
                    .map(|e| e.export_id.clone())
                    .collect::<Vec<_>>(),
            )
        };
        for id in export_ids {
            let _ = self.mark_export_deleted(owner, &id, true);
        }
        for id in retrieval_ids {
            let _ = self.mark_retrieval_deleted(owner, &id, true);
        }
        for id in search_ids {
            let _ = self.mark_search_deleted(owner, &id);
        }
        let _ = self.work_tx.send(WorkItem::Cleanup);
        self.write_audit(
            operator,
            "operator-revoke-owner",
            None,
            Some(owner),
            "ok",
            None,
        )?;
        Ok(())
    }

    /// Operator console: list all transfers (including orphaned/paused/unknown).
    pub fn list_all_transfers(&self) -> Vec<Value> {
        let st = self.state.lock().unwrap();
        st.transfers
            .values()
            .filter(|t| !t.deleted)
            .map(transfer_snapshot)
            .collect()
    }

    /// Operator console: record an immutable authorization binding a paused
    /// delivery's manifest digest to the node's new `profileRevision` and resume.
    pub fn authorize_revision(
        &self,
        transfer_id: &str,
        operator: &str,
        reviewed_destination: &str,
    ) -> Result<Value, ApiError> {
        let (node_id, new_rev, owner) = {
            let st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get(transfer_id)
                .filter(|t| !t.deleted && t.direction == TransferDirection::Delivery)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            if t.state != TransferState::Paused {
                return Err(ApiError::conflict("transfer is not paused"));
            }
            let node = self
                .node_config(&t.node_id)
                .ok_or_else(|| ApiError::not_found("node no longer configured"))?;
            (t.node_id.clone(), node.profile_revision, t.owner.clone())
        };
        if !self.sessions.is_archive_eligible(&owner, None) {
            return Err(ApiError::forbidden(
                "owner is not eligible in current gateway mode; cannot resume transfer",
            ));
        }
        let snapshot = {
            let mut st = self.state.lock().unwrap();
            let export_id = st
                .transfers
                .get(transfer_id)
                .map(|t| t.resource_id.clone())
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            let manifest_digest = st
                .exports
                .get(&export_id)
                .and_then(|e| e.manifest_digest.clone())
                .ok_or_else(|| ApiError::conflict("export is not sealed"))?;
            let t = st.transfers.get_mut(transfer_id).unwrap();
            if t.objects
                .iter()
                .any(|o| o.status == SlotTransferStatus::Unknown)
            {
                return Err(ApiError::conflict(
                    "reconcile all unknown slot outcomes before resuming a paused delivery",
                ));
            }
            for o in &mut t.objects {
                if o.status == SlotTransferStatus::Rejected {
                    o.status = SlotTransferStatus::Unsent;
                    o.dispatch_intent_persisted = false;
                    o.error = None;
                }
            }
            t.revision_authorizations.push(RevisionAuthorization {
                manifest_digest,
                profile_revision: new_rev.clone(),
                operator: operator.to_string(),
                authorized_at: iso(now_utc()),
                reviewed_destination: reviewed_destination.to_string(),
            });
            t.profile_revision = new_rev.clone();
            t.state = TransferState::Reconciling;
            t.sequence += 1;
            let snap = transfer_snapshot(t);
            self.persist_state(&st)?;
            snap
        };
        self.write_audit(
            operator,
            "authorize-revision-resume",
            Some(&node_id),
            Some(transfer_id),
            "resumed",
            None,
        )?;
        let _ = self.work_tx.send(WorkItem::Deliver {
            transfer_id: transfer_id.to_string(),
        });
        Ok(snapshot)
    }

    /// Operator console: record authoritative evidence against a slot (e.g. to
    /// resolve an `unknown` slot) and recompute the transfer's terminal state.
    pub fn record_slot_evidence(
        &self,
        transfer_id: &str,
        slot: usize,
        outcome: SlotTransferStatus,
        operator: &str,
        note: &str,
    ) -> Result<Value, ApiError> {
        let snapshot = {
            let mut st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get_mut(transfer_id)
                .filter(|t| !t.deleted && t.direction == TransferDirection::Delivery)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            let obj = t
                .objects
                .iter_mut()
                .find(|o| o.slot == slot)
                .ok_or_else(|| ApiError::invalid_spec("unknown slot"))?;
            obj.status = outcome;
            if outcome == SlotTransferStatus::Accepted {
                obj.error = None;
            } else {
                obj.error = Some(note.to_string());
            }
            t.state = compute_delivery_outcome(&t.objects, t.cancellation_requested);
            t.sequence += 1;
            let snap = transfer_snapshot(t);
            self.persist_state(&st)?;
            snap
        };
        self.write_audit(
            operator,
            "record-slot-evidence",
            None,
            Some(transfer_id),
            "reconciled",
            None,
        )?;
        Ok(snapshot)
    }

    fn require_grant(
        &self,
        owner: &str,
        node_id: &str,
        op: PacsOperation,
        family: Option<&str>,
    ) -> Result<(OwnerGrant, PacsNodeConfig), ApiError> {
        self.reload_external_files();
        let cfg = self.config.lock().unwrap();
        let node = cfg
            .node(node_id)
            .cloned()
            .ok_or_else(|| ApiError::forbidden("node is not authorized for this owner"))?;
        if !node.operations.contains(&op) {
            return Err(ApiError::forbidden("operation is not enabled on this node"));
        }
        if op == PacsOperation::Store && !cfg.cleanup.allow_protected_delivery_records {
            return Err(ApiError::forbidden(
                "send is disabled because protected delivery retention is forbidden by site policy",
            ));
        }
        if let Some(fam) = family {
            if !node.output_families.iter().any(|f| f == fam) {
                return Err(ApiError::forbidden(
                    "output family is not enabled on this node",
                ));
            }
        }
        drop(cfg);
        let grants = self.grants.lock().unwrap();
        let grant = grants
            .iter()
            .find(|g| g.owner == owner && g.node_id == node_id)
            .cloned()
            .ok_or_else(|| ApiError::forbidden("no active grant for this node"))?;
        if !grant.operations.contains(&op) {
            return Err(ApiError::forbidden("operation not permitted by grant"));
        }
        if let Some(fam) = family {
            if !grant.output_families.iter().any(|f| f == fam) {
                return Err(ApiError::forbidden("output family not permitted by grant"));
            }
        }
        Ok((grant, node))
    }

    fn check_idempotency(
        &self,
        owner: &str,
        route: &str,
        key: &str,
        request_digest: &str,
    ) -> Result<Option<String>, ApiError> {
        let compound = format!("{owner}:{route}:{key}");
        let st = self.state.lock().unwrap();
        if let Some(binding) = st.idempotency.get(&compound) {
            if is_expired(&binding.expires_at) {
                return Ok(None);
            }
            if binding.request_digest != request_digest {
                return Err(ApiError::conflict(
                    "Idempotency-Key already identifies a different request body",
                ));
            }
            return Ok(Some(binding.resource_id.clone()));
        }
        Ok(None)
    }

    fn save_idempotency(
        st: &mut PersistedState,
        owner: &str,
        route: &str,
        key: &str,
        request_digest: &str,
        resource_id: &str,
        expires_at: &str,
    ) {
        let compound = format!("{owner}:{route}:{key}");
        st.idempotency.insert(
            compound,
            IdempotencyBinding {
                request_digest: request_digest.to_string(),
                resource_id: resource_id.to_string(),
                expires_at: expires_at.to_string(),
            },
        );
    }

    fn store_blob(
        &self,
        st: &mut PersistedState,
        owner: &str,
        bytes: &[u8],
    ) -> Result<String, ApiError> {
        let hash = sha256_bytes(bytes);
        let limits = self.config.lock().unwrap().limits.clone();
        let add_bytes = bytes.len() as u64;
        // Compute current owner & installation staged bytes.
        let (owner_used, install_used) = self.staged_bytes(st, owner);
        if owner_used.saturating_add(add_bytes) > limits.owner_bytes {
            return Err(ApiError::too_large("owner PACS staging quota exceeded"));
        }
        if install_used.saturating_add(add_bytes) > limits.installation_bytes {
            return Err(ApiError::too_large(
                "installation PACS staging quota exceeded",
            ));
        }
        let blob_path = self.blobs_dir.join(&hash);
        if !blob_path.exists() {
            let tmp = self.blobs_dir.join(format!("{hash}.pending"));
            let mut opts = OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts
                .open(&tmp)
                .map_err(|e| ApiError::runner_unavailable(format!("blob write failed: {e}")))?;
            f.write_all(bytes)
                .and_then(|_| f.sync_all())
                .map_err(|e| ApiError::runner_unavailable(format!("blob write failed: {e}")))?;
            fs::rename(&tmp, &blob_path)
                .map_err(|e| ApiError::runner_unavailable(format!("blob rename failed: {e}")))?;
        }
        *st.blob_refs.entry(hash.clone()).or_insert(0) += 1;
        Ok(hash)
    }

    fn staged_bytes(&self, st: &PersistedState, owner: &str) -> (u64, u64) {
        let mut owner_total = 0u64;
        let mut install_total = 0u64;
        for r in st.retrievals.values().filter(|r| !r.deleted) {
            let b: u64 = r
                .inputs
                .iter()
                .flat_map(|i| i.objects.iter())
                .map(|o| o.bytes)
                .sum();
            install_total = install_total.saturating_add(b);
            if r.owner == owner {
                owner_total = owner_total.saturating_add(b);
            }
        }
        for e in st.exports.values().filter(|e| !e.deleted) {
            let b: u64 = e.slots.iter().map(|s| s.bytes).sum();
            install_total = install_total.saturating_add(b);
            if e.owner == owner {
                owner_total = owner_total.saturating_add(b);
            }
        }
        (owner_total, install_total)
    }

    /// `POST /api/v1/dicom/searches`
    pub async fn create_search(
        &self,
        owner: &str,
        token: &str,
        key: &str,
        body: &Value,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let obj = body
            .as_object()
            .ok_or_else(|| ApiError::invalid_spec("search body must be a JSON object"))?;
        for k in obj.keys() {
            if !matches!(k.as_str(), "nodeId" | "profileRevision" | "filters") {
                return Err(ApiError::invalid_spec(format!("unknown field '{k}'")));
            }
        }
        let node_id = obj
            .get("nodeId")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("nodeId is required"))?;
        let profile_revision = obj
            .get("profileRevision")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("profileRevision is required"))?;
        let filters_val = obj
            .get("filters")
            .and_then(Value::as_object)
            .ok_or_else(|| ApiError::invalid_spec("filters must be an object"))?;
        for fk in filters_val.keys() {
            if !matches!(
                fk.as_str(),
                "patientId"
                    | "patientName"
                    | "studyDate"
                    | "accessionNumber"
                    | "studyInstanceUid"
                    | "studyDescription"
                    | "modality"
            ) {
                return Err(ApiError::invalid_spec(format!("unknown filter '{fk}'")));
            }
        }
        let filters: SearchFilters = serde_json::from_value(Value::Object(filters_val.clone()))
            .map_err(|e| ApiError::invalid_spec(format!("invalid filters: {e}")))?;
        if !has_meaningful_filter(&filters) {
            return Err(ApiError::invalid_spec(
                "unbounded search rejected: supply at least one non-wildcard filter",
            ));
        }
        let req_digest = sha256_json(body);
        if let Some(existing_id) = self.check_idempotency(owner, "searches", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(rec) = st.searches.get(&existing_id) {
                if !rec.deleted && !is_expired(&rec.expires_at) {
                    return Ok(search_response(rec));
                }
            }
        }
        let (grant, node) = self.require_grant(owner, node_id, PacsOperation::Search, None)?;
        if node.profile_revision != profile_revision {
            return Err(ApiError::profile_changed(
                "node profileRevision changed; refresh discovery before searching",
            ));
        }
        if !grant.study_scope.allows_query(&filters) {
            return Err(ApiError::forbidden(
                "search filters fall outside the owner's authorized study scope",
            ));
        }
        let adapter = self
            .adapter(node_id)
            .ok_or_else(|| ApiError::runner_unavailable("adapter unavailable"))?;
        let raw_studies = adapter
            .find(&filters)
            .await
            .map_err(|e| ApiError::runner_unavailable(format!("PACS search failed: {e}")))?;

        let limits = self.config.lock().unwrap().limits.clone();
        // Re-apply policy to returned studies.
        let authorized: Vec<RemoteStudySummary> = raw_studies
            .into_iter()
            .filter(|s| grant.study_scope.allows_study(s))
            .collect();
        if authorized.len() > limits.max_search_results {
            return Err(ApiError::too_many_results(format!(
                "search returned {} studies (limit {}); narrow your filters",
                authorized.len(),
                limits.max_search_results
            )));
        }

        let created = now_utc();
        let expires = created + chrono::Duration::seconds(limits.search_seconds as i64);
        let search_id = new_job_id();
        let studies: Vec<SearchStudyEntry> = authorized
            .into_iter()
            .map(|study| SearchStudyEntry {
                study_handle: new_job_id(),
                study_instance_uid: study.study_instance_uid,
                patient_id: study.patient_id,
                issuer_of_patient_id: study.issuer_of_patient_id,
                original_attributes: OriginalAttributes {
                    patient_name: study.patient_name,
                    patient_birth_date: study.patient_birth_date,
                    patient_sex: study.patient_sex,
                    accession_number: study.accession_number,
                },
                study_date: study.study_date,
                study_description: study.study_description,
                series: study
                    .series
                    .into_iter()
                    .map(|s: RemoteSeriesSummary| SearchSeriesEntry {
                        series_id: new_job_id(),
                        series_instance_uid: s.series_instance_uid,
                        modality: s.modality,
                        series_description: s.series_description,
                        series_number: s.series_number,
                        instance_count: s.instance_count,
                    })
                    .collect(),
            })
            .collect();

        let rec = SearchRecord {
            search_id: search_id.clone(),
            owner: owner.to_string(),
            node_id: node_id.to_string(),
            profile_revision: node.profile_revision,
            created_at: iso(created),
            expires_at: iso(expires),
            studies,
            deleted: false,
        };
        let resp = search_response(&rec);
        {
            let mut st = self.state.lock().unwrap();
            Self::save_idempotency(
                &mut st,
                owner,
                "searches",
                key,
                &req_digest,
                &search_id,
                &rec.expires_at,
            );
            st.searches.insert(search_id.clone(), rec);
            self.persist_state(&st)?;
        }
        self.write_audit(owner, "search", Some(node_id), Some(&search_id), "ok", None)?;
        Ok(resp)
    }

    /// `POST /api/v1/dicom/retrievals`
    pub async fn create_retrieval(
        &self,
        owner: &str,
        token: &str,
        key: &str,
        body: &Value,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let obj = body
            .as_object()
            .ok_or_else(|| ApiError::invalid_spec("retrieval body must be a JSON object"))?;
        for k in obj.keys() {
            if !matches!(k.as_str(), "searchId" | "inputs") {
                return Err(ApiError::invalid_spec(format!("unknown field '{k}'")));
            }
        }
        let search_id = obj
            .get("searchId")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("searchId is required"))?;
        let inputs_val = obj
            .get("inputs")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| ApiError::invalid_spec("inputs must be a non-empty array"))?;

        let mut requested: Vec<(String, String)> = Vec::with_capacity(inputs_val.len());
        let mut seen_roles = BTreeSet::new();
        for item in inputs_val {
            let role = item
                .get("role")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ApiError::invalid_spec("each input requires a non-empty role"))?;
            let series_id = item
                .get("seriesId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ApiError::invalid_spec("each input requires seriesId"))?;
            if !seen_roles.insert(role.to_string()) {
                return Err(ApiError::invalid_spec(format!("duplicate role '{role}'")));
            }
            requested.push((role.to_string(), series_id.to_string()));
        }

        let req_digest = sha256_json(body);
        if let Some(existing_id) = self.check_idempotency(owner, "retrievals", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(ret) = st.retrievals.get(&existing_id) {
                if !ret.deleted {
                    return Ok(json!({
                        "retrievalId": ret.retrieval_id,
                        "transferId": ret.transfer_id,
                        "nodeId": ret.node_id,
                        "profileRevision": ret.profile_revision,
                        "status": ret.status,
                        "expiresAt": ret.expires_at,
                    }));
                }
            }
        }

        // Resolve handles within one unexpired search and one study.
        let search = {
            let st = self.state.lock().unwrap();
            let s = st
                .searches
                .get(search_id)
                .filter(|s| s.owner == owner && !s.deleted)
                .ok_or_else(|| ApiError::not_found("no such search"))?;
            if is_expired(&s.expires_at) {
                return Err(ApiError::expired("search handle has expired"));
            }
            s.clone()
        };

        let (grant, node) =
            self.require_grant(owner, &search.node_id, PacsOperation::Retrieve, None)?;
        if node.profile_revision != search.profile_revision {
            return Err(ApiError::profile_changed(
                "node profileRevision changed since search; run a new search",
            ));
        }

        let mut matched_study: Option<&SearchStudyEntry> = None;
        let mut resolved_series: Vec<(String, String)> = Vec::new();
        for (role, series_id) in &requested {
            let mut found = None;
            for study in &search.studies {
                if let Some(series) = study.series.iter().find(|s| &s.series_id == series_id) {
                    found = Some((study, series));
                    break;
                }
            }
            let (study, series) = found
                .ok_or_else(|| ApiError::invalid_spec(format!("unknown seriesId '{series_id}'")))?;
            match matched_study {
                None => matched_study = Some(study),
                Some(prev) if prev.study_handle != study.study_handle => {
                    return Err(ApiError::invalid_spec(
                        "all retrieval inputs must belong to one study",
                    ));
                }
                Some(_) => {}
            }
            resolved_series.push((role.clone(), series.series_instance_uid.clone()));
        }
        let study = matched_study.unwrap();

        // Freeze the exact expected SOP inventory before retrieval.
        let adapter = self
            .adapter(&search.node_id)
            .ok_or_else(|| ApiError::runner_unavailable("adapter unavailable"))?;
        let limits = self.config.lock().unwrap().limits.clone();
        let mut frozen_inputs = Vec::with_capacity(resolved_series.len());
        let mut total_instances = 0usize;
        for (role, series_uid) in resolved_series {
            let expected = adapter
                .series_inventory(&study.study_instance_uid, &series_uid)
                .await
                .map_err(|e| {
                    ApiError::runner_unavailable(format!("failed to freeze series inventory: {e}"))
                })?;
            if expected.is_empty() {
                return Err(ApiError::invalid_spec(format!(
                    "series '{series_uid}' has no instances"
                )));
            }
            total_instances = total_instances.saturating_add(expected.len());
            if total_instances > limits.max_instances {
                return Err(ApiError::too_large(format!(
                    "retrieval expects {total_instances} instances (limit {})",
                    limits.max_instances
                )));
            }
            frozen_inputs.push(RetrievalInputRecord {
                role,
                series_instance_uid: series_uid,
                expected_sop_instance_uids: expected,
                received_sop_instance_uids: Vec::new(),
                objects: Vec::new(),
            });
        }

        let created = now_utc();
        let expires = created + chrono::Duration::seconds(limits.retention_seconds as i64);
        let retrieval_id = new_job_id();
        let transfer_id = new_job_id();

        let mut transfer_objects = Vec::with_capacity(total_instances);
        let mut slot_idx = 0usize;
        for input in &frozen_inputs {
            for uid in &input.expected_sop_instance_uids {
                transfer_objects.push(TransferObjectRecord {
                    slot: slot_idx,
                    sop_instance_uid: uid.clone(),
                    status: SlotTransferStatus::Unsent,
                    dispatch_intent_persisted: false,
                    adapter_operation_id: None,
                    adapter_local_id: None,
                    warning: None,
                    error: None,
                });
                slot_idx += 1;
            }
        }

        let ret = RetrievalRecord {
            retrieval_id: retrieval_id.clone(),
            transfer_id: transfer_id.clone(),
            owner: owner.to_string(),
            principal: grant.principal,
            node_id: node.id.clone(),
            profile_revision: node.profile_revision.clone(),
            destination_identity: node.destination_identity.clone(),
            patient_id: study.patient_id.clone(),
            issuer_of_patient_id: study.issuer_of_patient_id.clone(),
            study_instance_uid: study.study_instance_uid.clone(),
            original_attributes: study.original_attributes.clone(),
            status: RetrievalStatus::Queued,
            created_at: iso(created),
            expires_at: iso(expires),
            inputs: frozen_inputs,
            manifest_digest: None,
            error: None,
            deleted: false,
        };
        let transfer = TransferRecord {
            transfer_id: transfer_id.clone(),
            owner: owner.to_string(),
            principal: ret.principal.clone(),
            direction: TransferDirection::Retrieval,
            resource_id: retrieval_id.clone(),
            node_id: node.id.clone(),
            profile_revision: node.profile_revision.clone(),
            state: TransferState::Queued,
            sequence: 1,
            created_at: iso(created),
            expires_at: iso(expires),
            cancellation_requested: false,
            objects: transfer_objects,
            aggregate_receipt: None,
            verification: VerificationRecord::default(),
            warnings: Vec::new(),
            error: None,
            revision_authorizations: Vec::new(),
            deleted: false,
        };
        let resp = json!({
            "retrievalId": ret.retrieval_id,
            "transferId": ret.transfer_id,
            "nodeId": ret.node_id,
            "profileRevision": ret.profile_revision,
            "status": ret.status,
            "expiresAt": ret.expires_at,
        });
        {
            let mut st = self.state.lock().unwrap();
            Self::save_idempotency(
                &mut st,
                owner,
                "retrievals",
                key,
                &req_digest,
                &retrieval_id,
                &ret.expires_at,
            );
            st.retrievals.insert(retrieval_id.clone(), ret);
            st.transfers.insert(transfer_id.clone(), transfer);
            self.persist_state(&st)?;
        }
        self.write_audit(
            owner,
            "retrieval-create",
            Some(&node.id),
            Some(&retrieval_id),
            "queued",
            Some(json!({
                "patientId": study.patient_id,
                "studyInstanceUid": study.study_instance_uid,
            })),
        )?;
        let _ = self.work_tx.send(WorkItem::Retrieve { transfer_id });
        Ok(resp)
    }

    async fn run_retrieval(&self, transfer_id: &str) {
        let (owner, node_id, retrieval_id, study_uid, expected_rev) = {
            let st = self.state.lock().unwrap();
            let Some(t) = st.transfers.get(transfer_id) else {
                return;
            };
            if t.deleted || t.cancellation_requested || t.state != TransferState::Queued {
                return;
            }
            let Some(r) = st.retrievals.get(&t.resource_id) else {
                return;
            };
            if r.deleted || is_expired(&r.expires_at) {
                return;
            }
            (
                t.owner.clone(),
                t.node_id.clone(),
                r.retrieval_id.clone(),
                r.study_instance_uid.clone(),
                t.profile_revision.clone(),
            )
        };

        // Recheck eligibility, grant and profile revision before outbound operation.
        let eligible = self.sessions.is_archive_eligible(&owner, None);
        let grant_ok = self
            .require_grant(&owner, &node_id, PacsOperation::Retrieve, None)
            .ok()
            .filter(|(_, node)| node.profile_revision == expected_rev);
        if !eligible || grant_ok.is_none() {
            self.pause_transfer(transfer_id);
            return;
        }
        let Some(adapter) = self.adapter(&node_id) else {
            self.fail_retrieval(
                transfer_id,
                &retrieval_id,
                "adapter-unavailable",
                "PACS adapter unavailable",
            );
            return;
        };
        let spool_limit = self.config.lock().unwrap().limits.receiver_spool_bytes;

        // Transition to receiving.
        self.update_retrieval_state(
            transfer_id,
            &retrieval_id,
            RetrievalStatus::Receiving,
            TransferState::Receiving,
        );

        // Determine missing SOP UIDs per input role.
        let plan: Vec<(usize, String, Vec<String>)> = {
            let st = self.state.lock().unwrap();
            let Some(r) = st.retrievals.get(&retrieval_id) else {
                return;
            };
            r.inputs
                .iter()
                .enumerate()
                .map(|(idx, inp)| {
                    let have: BTreeSet<&String> = inp.received_sop_instance_uids.iter().collect();
                    let missing: Vec<String> = inp
                        .expected_sop_instance_uids
                        .iter()
                        .filter(|u| !have.contains(u))
                        .cloned()
                        .collect();
                    (idx, inp.series_instance_uid.clone(), missing)
                })
                .collect()
        };

        let mut received_local_ids: Vec<String> = Vec::new();
        for (input_idx, series_uid, missing_uids) in plan {
            if missing_uids.is_empty() {
                continue;
            }
            if self.is_transfer_cancelled_or_paused(transfer_id) {
                self.cancel_retrieval_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &node_id,
                    received_local_ids,
                )
                .await;
                return;
            }
            let retrieved = match adapter
                .retrieve_instances(&study_uid, &series_uid, &missing_uids, spool_limit)
                .await
            {
                Ok(items) => items,
                Err(err) => {
                    let code = if err.starts_with("quota-exceeded") {
                        "quota-exceeded"
                    } else if err.starts_with("inventory-changed") {
                        "inventory-changed"
                    } else {
                        "retrieve-failed"
                    };
                    if code == "quota-exceeded" {
                        let _ = adapter.delete_local(&received_local_ids).await;
                    }
                    self.fail_retrieval(transfer_id, &retrieval_id, code, &err);
                    return;
                }
            };

            if self.is_transfer_cancelled_or_paused(transfer_id) {
                for item in &retrieved {
                    if let Some(lid) = &item.adapter_local_id {
                        received_local_ids.push(lid.clone());
                    }
                }
                self.cancel_retrieval_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &node_id,
                    received_local_ids,
                )
                .await;
                return;
            }

            // Store and parse each retrieved object (keep MutexGuard strictly scoped before any await).
            let (batch_error, snap) = {
                let mut st = self.state.lock().unwrap();
                let mut batch_error: Option<(&'static str, String)> = None;
                for item in retrieved {
                    if let Some(lid) = &item.adapter_local_id {
                        received_local_ids.push(lid.clone());
                    }
                    let parsed = match parse_dicom(&item.bytes) {
                        Ok(p) => p,
                        Err(e) => {
                            batch_error =
                                Some(("invalid-dicom", format!("unreadable DICOM object: {e}")));
                            break;
                        }
                    };
                    if parsed.sop_instance_uid != item.sop_instance_uid {
                        batch_error = Some((
                            "inventory-changed",
                            "retrieved object SOPInstanceUID does not match frozen inventory"
                                .into(),
                        ));
                        break;
                    }
                    if parsed.study_instance_uid != study_uid
                        || parsed.series_instance_uid != series_uid
                    {
                        batch_error = Some((
                            "mixed-identity",
                            "retrieved object study/series UID does not match selected study"
                                .into(),
                        ));
                        break;
                    }
                    let hash = match self.store_blob(&mut st, &owner, &item.bytes) {
                        Ok(h) => h,
                        Err(api_err) => {
                            batch_error = Some(("quota-exceeded", api_err.message));
                            break;
                        }
                    };
                    // Check for conflicting bytes if already recorded.
                    if let Some(ret) = st.retrievals.get_mut(&retrieval_id) {
                        if let Some(existing_obj) = ret.inputs[input_idx]
                            .objects
                            .iter()
                            .find(|o| o.sop_instance_uid == parsed.sop_instance_uid)
                        {
                            if existing_obj.sha256 != hash {
                                batch_error = Some((
                                    "conflict",
                                    "conflicting bytes received for already-recorded SOPInstanceUID"
                                        .into(),
                                ));
                                break;
                            }
                            continue;
                        }
                        ret.inputs[input_idx]
                            .received_sop_instance_uids
                            .push(parsed.sop_instance_uid.clone());
                        ret.inputs[input_idx].objects.push(RetrievedObjectRecord {
                            object_id: new_job_id(),
                            bytes: item.bytes.len() as u64,
                            sha256: hash,
                            series_instance_uid: parsed.series_instance_uid.clone(),
                            sop_class_uid: parsed.sop_class_uid.clone(),
                            sop_instance_uid: parsed.sop_instance_uid.clone(),
                            frame_of_reference_uid: parsed.frame_of_reference_uid.clone(),
                            transfer_syntax_uid: parsed.transfer_syntax_uid.clone(),
                            frames: parsed.frames(),
                            adapter_local_id: item.adapter_local_id,
                        });
                    }
                    if let Some(t) = st.transfers.get_mut(transfer_id) {
                        if let Some(o) = t
                            .objects
                            .iter_mut()
                            .find(|o| o.sop_instance_uid == parsed.sop_instance_uid)
                        {
                            o.status = SlotTransferStatus::Accepted;
                        }
                        t.sequence += 1;
                    }
                }
                if batch_error.is_some() {
                    (batch_error, None)
                } else {
                    let snap = st.transfers.get(transfer_id).cloned();
                    let _ = self.persist_state(&st);
                    (None, snap)
                }
            };
            if let Some((code, msg)) = batch_error {
                if code == "quota-exceeded" {
                    let _ = adapter.delete_local(&received_local_ids).await;
                }
                self.fail_retrieval(transfer_id, &retrieval_id, code, &msg);
                return;
            }
            if let Some(t) = snap {
                self.emit_transfer_state(&t, false);
            }
        }

        // Quarantine any unsolicited instances sitting in gateway Orthanc outside all live inventories.
        let allowed_sops = self.all_active_sop_uids(&node_id);
        if let Ok(quarantined) = adapter.quarantine_unsolicited(&allowed_sops).await {
            if !quarantined.is_empty() {
                let _ = self.write_audit(
                    "gateway",
                    "quarantine-unsolicited",
                    Some(&node_id),
                    Some(&retrieval_id),
                    &format!("quarantined:{}", quarantined.len()),
                    None,
                );
            }
        }

        // Validate complete frozen inventory.
        self.update_retrieval_state(
            transfer_id,
            &retrieval_id,
            RetrievalStatus::Validating,
            TransferState::Validating,
        );

        let final_snap = {
            let mut st = self.state.lock().unwrap();
            let Some(ret) = st.retrievals.get_mut(&retrieval_id) else {
                return;
            };
            let mut complete = true;
            for inp in &mut ret.inputs {
                inp.received_sop_instance_uids.sort();
                inp.objects
                    .sort_by(|a, b| a.sop_instance_uid.cmp(&b.sop_instance_uid));
                if inp.received_sop_instance_uids != inp.expected_sop_instance_uids {
                    complete = false;
                }
            }
            if !complete {
                drop(st);
                self.fail_retrieval(
                    transfer_id,
                    &retrieval_id,
                    "incomplete-inventory",
                    "received SOP inventory does not match frozen expected inventory",
                );
                return;
            }
            let digest = sha256_json(&retrieval_manifest_value(ret, None));
            ret.manifest_digest = Some(digest);
            ret.status = RetrievalStatus::Ready;
            ret.error = None;
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                t.state = TransferState::Ready;
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            let _ = self.persist_state(&st);
            snap
        };
        if let Some(t) = final_snap {
            self.emit_transfer_state(&t, true);
        }
        let _ = self.write_audit(
            &owner,
            "retrieval-ready",
            Some(&node_id),
            Some(&retrieval_id),
            "ready",
            None,
        );
    }

    fn all_active_sop_uids(&self, node_id: &str) -> BTreeSet<String> {
        let st = self.state.lock().unwrap();
        let mut allowed = BTreeSet::new();
        for r in st
            .retrievals
            .values()
            .filter(|r| !r.deleted && r.node_id == node_id)
        {
            for inp in &r.inputs {
                for u in &inp.expected_sop_instance_uids {
                    allowed.insert(u.clone());
                }
            }
        }
        for e in st
            .exports
            .values()
            .filter(|e| !e.deleted && e.node_id == node_id)
        {
            for s in &e.slots {
                allowed.insert(s.sop_instance_uid.clone());
            }
        }
        allowed
    }

    async fn cancel_retrieval_cleanup(
        &self,
        transfer_id: &str,
        retrieval_id: &str,
        node_id: &str,
        local_ids: Vec<String>,
    ) {
        if let Some(adapter) = self.adapter(node_id) {
            let _ = adapter.delete_local(&local_ids).await;
        }
        let snap = {
            let mut st = self.state.lock().unwrap();
            if let Some(ret) = st.retrievals.get_mut(retrieval_id) {
                ret.status = RetrievalStatus::Cancelled;
            }
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                t.state = TransferState::Cancelled;
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            let _ = self.persist_state(&st);
            snap
        };
        if let Some(t) = snap {
            self.emit_transfer_state(&t, true);
        }
    }

    fn update_retrieval_state(
        &self,
        transfer_id: &str,
        retrieval_id: &str,
        r_status: RetrievalStatus,
        t_state: TransferState,
    ) {
        let snap = {
            let mut st = self.state.lock().unwrap();
            if let Some(r) = st.retrievals.get_mut(retrieval_id) {
                r.status = r_status;
            }
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                t.state = t_state;
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            let _ = self.persist_state(&st);
            snap
        };
        if let Some(t) = snap {
            self.emit_transfer_state(&t, false);
        }
    }

    fn fail_retrieval(&self, transfer_id: &str, retrieval_id: &str, code: &str, message: &str) {
        let snap = {
            let mut st = self.state.lock().unwrap();
            let err = ErrorDetail {
                code: code.to_string(),
                message: message.to_string(),
            };
            if let Some(r) = st.retrievals.get_mut(retrieval_id) {
                r.status = RetrievalStatus::Failed;
                r.error = Some(err.clone());
            }
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                t.state = TransferState::Failed;
                t.error = Some(err);
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            let _ = self.persist_state(&st);
            snap
        };
        if let Some(t) = snap {
            self.emit_transfer_state(&t, true);
        }
    }

    fn pause_transfer(&self, transfer_id: &str) {
        let snap = {
            let mut st = self.state.lock().unwrap();
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                t.state = TransferState::Paused;
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            let _ = self.persist_state(&st);
            snap
        };
        if let Some(t) = snap {
            self.emit_transfer_state(&t, true);
        }
    }

    fn is_transfer_cancelled_or_paused(&self, transfer_id: &str) -> bool {
        let st = self.state.lock().unwrap();
        st.transfers.get(transfer_id).is_none_or(|t| {
            t.deleted || t.cancellation_requested || t.state == TransferState::Paused
        })
    }

    /// `GET /api/v1/dicom/retrievals/{id}`
    pub fn get_retrieval(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let st = self.state.lock().unwrap();
        let ret = st
            .retrievals
            .get(id)
            .filter(|r| r.owner == owner && !r.deleted)
            .ok_or_else(|| ApiError::not_found("no such retrieval"))?;
        if is_expired(&ret.expires_at) {
            return Err(ApiError::expired("retrieval has expired"));
        }
        let manifest = if ret.status == RetrievalStatus::Ready {
            Some(retrieval_manifest_value(
                ret,
                ret.manifest_digest.as_deref(),
            ))
        } else {
            None
        };
        Ok(json!({
            "retrievalId": ret.retrieval_id,
            "transferId": ret.transfer_id,
            "nodeId": ret.node_id,
            "profileRevision": ret.profile_revision,
            "status": ret.status,
            "expiresAt": ret.expires_at,
            "error": ret.error,
            "manifest": manifest,
        }))
    }

    /// `GET /api/v1/dicom/retrievals/{id}/instances/{objectId}`
    pub fn get_retrieval_instance_path(
        &self,
        owner: &str,
        token: &str,
        retrieval_id: &str,
        object_id: &str,
    ) -> Result<(PathBuf, u64, String), ApiError> {
        self.require_eligible(owner, token)?;
        let st = self.state.lock().unwrap();
        let ret = st
            .retrievals
            .get(retrieval_id)
            .filter(|r| r.owner == owner && !r.deleted)
            .ok_or_else(|| ApiError::not_found("no such retrieval"))?;
        if is_expired(&ret.expires_at) {
            return Err(ApiError::expired("retrieval has expired"));
        }
        if ret.status != RetrievalStatus::Ready {
            return Err(ApiError::conflict("retrieval is not ready"));
        }
        let obj = ret
            .inputs
            .iter()
            .flat_map(|i| i.objects.iter())
            .find(|o| o.object_id == object_id)
            .ok_or_else(|| ApiError::not_found("no such instance"))?;
        let path = self.blobs_dir.join(&obj.sha256);
        if !path.exists() {
            return Err(ApiError::not_found("staged instance bytes not found"));
        }
        Ok((path, obj.bytes, obj.sha256.clone()))
    }

    /// `POST /api/v1/dicom/exports`
    pub fn create_export(
        &self,
        owner: &str,
        token: &str,
        key: &str,
        body: &Value,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let obj = body
            .as_object()
            .ok_or_else(|| ApiError::invalid_spec("export body must be a JSON object"))?;
        for k in obj.keys() {
            if !matches!(
                k.as_str(),
                "retrievalId"
                    | "nodeId"
                    | "profileRevision"
                    | "family"
                    | "method"
                    | "resultDigest"
                    | "mapping"
                    | "objectCount"
            ) {
                return Err(ApiError::invalid_spec(format!("unknown field '{k}'")));
            }
        }
        let retrieval_id = obj
            .get("retrievalId")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("retrievalId is required"))?;
        let node_id = obj
            .get("nodeId")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("nodeId is required"))?;
        let profile_revision = obj
            .get("profileRevision")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("profileRevision is required"))?;
        let family = obj
            .get("family")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("family is required"))?;
        let method = obj
            .get("method")
            .ok_or_else(|| ApiError::invalid_spec("method is required"))?;
        let result_digest = obj
            .get("resultDigest")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ApiError::invalid_spec("resultDigest is required"))?;
        let mapping = obj
            .get("mapping")
            .ok_or_else(|| ApiError::invalid_spec("mapping is required"))?;
        let object_count = obj
            .get("objectCount")
            .and_then(Value::as_u64)
            .ok_or_else(|| ApiError::invalid_spec("objectCount must be a positive integer"))?
            as usize;

        let limits = self.config.lock().unwrap().limits.clone();
        if object_count == 0 {
            return Err(ApiError::invalid_spec("objectCount must be >= 1"));
        }
        if object_count > limits.max_instances {
            return Err(ApiError::too_large(format!(
                "objectCount {object_count} exceeds maxInstances {}",
                limits.max_instances
            )));
        }

        let req_digest = sha256_json(body);
        if let Some(existing_id) = self.check_idempotency(owner, "exports", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(exp) = st.exports.get(&existing_id) {
                if !exp.deleted && !is_expired(&exp.expires_at) {
                    return Ok(export_reservation_response(exp));
                }
            }
        }

        let (grant, node) =
            self.require_grant(owner, node_id, PacsOperation::Store, Some(family))?;
        if node.profile_revision != profile_revision {
            return Err(ApiError::profile_changed(
                "node profileRevision changed; refresh discovery before creating export",
            ));
        }

        let mut st = self.state.lock().unwrap();
        let ret = st
            .retrievals
            .get(retrieval_id)
            .filter(|r| r.owner == owner && !r.deleted)
            .ok_or_else(|| ApiError::not_found("no such retrieval"))?
            .clone();
        if is_expired(&ret.expires_at) {
            return Err(ApiError::expired("retrieval has expired"));
        }
        if ret.status != RetrievalStatus::Ready {
            return Err(ApiError::conflict("retrieval is not ready"));
        }

        // Canonical source SOP inventory digest & natural key (independent of search handles,
        // pairing, slot order and profile revision).
        let mut canonical_source_inputs: Vec<Value> = ret
            .inputs
            .iter()
            .map(|inp| {
                let mut uids = inp.expected_sop_instance_uids.clone();
                uids.sort();
                json!({ "role": inp.role, "sopInstanceUids": uids })
            })
            .collect();
        canonical_source_inputs.sort_by(|a, b| a["role"].as_str().cmp(&b["role"].as_str()));
        let source_inventory_digest = sha256_json(&Value::Array(canonical_source_inputs.clone()));
        let natural_key_digest = sha256_json(&json!({
            "principal": grant.principal,
            "sourceInventory": canonical_source_inputs,
            "mapping": mapping,
            "method": method,
            "resultDigest": result_digest,
            "family": family,
            "destinationIdentity": node.destination_identity,
        }));

        // Check protected delivery records first (blocks replay after expiry and rejected-all sends).
        {
            let protected = self.protected.lock().unwrap();
            let now = now_utc();
            if protected.iter().any(|rec| {
                rec.natural_key_digest == natural_key_digest
                    && rec
                        .prevent_until
                        .as_deref()
                        .and_then(parse_iso)
                        .is_none_or(|until| now < until)
            }) {
                return Err(ApiError::conflict(
                    "a protected delivery record already exists for this result; operator resolution or renewed review after prevention window is required",
                ));
            }
        }

        // Atomic deduplication by canonical natural key.
        if let Some(existing) = st
            .exports
            .values()
            .find(|e| {
                !e.deleted
                    && !is_expired(&e.expires_at)
                    && e.natural_key_digest == natural_key_digest
            })
            .cloned()
        {
            if existing.owner != owner {
                return Err(ApiError::forbidden(
                    "an existing export reservation for this result belongs to another pairing; operator resolution required",
                ));
            }
            if existing.slots.len() != object_count {
                return Err(ApiError::conflict(
                    "conflicting objectCount for existing natural-key export reservation",
                ));
            }
            Self::save_idempotency(
                &mut st,
                owner,
                "exports",
                key,
                &req_digest,
                &existing.export_id,
                &existing.expires_at,
            );
            self.persist_state(&st)?;
            return Ok(export_reservation_response(&existing));
        }

        // Collect all source UIDs to guarantee zero collision.
        let mut forbidden_uids: BTreeSet<String> = BTreeSet::new();
        forbidden_uids.insert(ret.study_instance_uid.clone());
        for inp in &ret.inputs {
            forbidden_uids.insert(inp.series_instance_uid.clone());
            for u in &inp.expected_sop_instance_uids {
                forbidden_uids.insert(u.clone());
            }
        }
        let mut alloc_uid = || {
            let mut uid = new_dicom_uid();
            while forbidden_uids.contains(&uid) {
                uid = new_dicom_uid();
            }
            forbidden_uids.insert(uid.clone());
            uid
        };

        let series_uid = alloc_uid();
        let slots: Vec<ExportSlotRecord> = (0..object_count)
            .map(|slot| ExportSlotRecord {
                slot,
                sop_instance_uid: alloc_uid(),
                sha256: None,
                bytes: 0,
                sop_class_uid: None,
                transfer_syntax_uid: None,
                source_image_sop_uids: Vec::new(),
            })
            .collect();

        let created = now_utc();
        let default_exp = created + chrono::Duration::seconds(limits.retention_seconds as i64);
        let parent_exp = parse_iso(&ret.expires_at).unwrap_or(default_exp);
        let expires = default_exp.min(parent_exp);
        let export_id = new_job_id();

        let exp = ExportRecord {
            export_id: export_id.clone(),
            retrieval_id: ret.retrieval_id.clone(),
            owner: owner.to_string(),
            principal: grant.principal,
            node_id: node.id.clone(),
            profile_revision: node.profile_revision.clone(),
            destination_identity: node.destination_identity.clone(),
            family: family.to_string(),
            method: method.clone(),
            result_digest: result_digest.to_string(),
            mapping: mapping.clone(),
            natural_key_digest,
            source_inventory_digest,
            request_key_digest: sha256_bytes(key.as_bytes()),
            series_instance_uid: series_uid,
            status: ExportStatus::Staging,
            slots,
            manifest_digest: None,
            transfer_id: None,
            created_at: iso(created),
            expires_at: iso(expires),
            deleted: false,
        };
        let resp = export_reservation_response(&exp);
        Self::save_idempotency(
            &mut st,
            owner,
            "exports",
            key,
            &req_digest,
            &export_id,
            &exp.expires_at,
        );
        st.exports.insert(export_id.clone(), exp);
        self.persist_state(&st)?;
        drop(st);
        self.write_audit(
            owner,
            "export-reserve",
            Some(&node.id),
            Some(&export_id),
            "staging",
            None,
        )?;
        Ok(resp)
    }

    /// `POST /api/v1/dicom/exports/{id}/objects/{slot}`
    pub fn upload_export_object(
        &self,
        owner: &str,
        token: &str,
        export_id: &str,
        slot_index: usize,
        bytes: &[u8],
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        if bytes.is_empty() {
            return Err(ApiError::invalid_spec("empty DICOM object body"));
        }
        let parsed = parse_dicom(bytes)
            .map_err(|e| ApiError::invalid_spec(format!("invalid DICOM object: {e}")))?;

        let mut st = self.state.lock().unwrap();
        let exp = st
            .exports
            .get(export_id)
            .filter(|e| e.owner == owner && !e.deleted)
            .ok_or_else(|| ApiError::not_found("no such export"))?
            .clone();
        if is_expired(&exp.expires_at) {
            return Err(ApiError::expired("export has expired"));
        }
        if exp.status != ExportStatus::Staging {
            return Err(ApiError::conflict("export is no longer in staging state"));
        }
        let slot = exp
            .slots
            .get(slot_index)
            .ok_or_else(|| ApiError::invalid_spec("slot out of range"))?;

        // Check reservation UIDs and reject source UID reuse.
        if parsed.series_instance_uid != exp.series_instance_uid {
            return Err(ApiError::invalid_spec(
                "SeriesInstanceUID does not match reserved export series UID",
            ));
        }
        if parsed.sop_instance_uid != slot.sop_instance_uid {
            return Err(ApiError::invalid_spec(
                "SOPInstanceUID does not match reserved slot UID",
            ));
        }
        if parsed.has_private_tags {
            return Err(ApiError::invalid_spec(
                "private DICOM tags are not permitted in PACS exports",
            ));
        }
        if exp.family == "derivedMR" {
            if let Some(bad) = parsed
                .top_level_tags
                .iter()
                .find(|tag| !is_allowed_derived_mr_tag(**tag))
            {
                return Err(ApiError::invalid_spec(format!(
                    "disallowed DICOM tag ({:04x},{:04x}) for derivedMR export",
                    bad.0, bad.1
                )));
            }
        }
        let node = self
            .node_config(&exp.node_id)
            .ok_or_else(|| ApiError::not_found("destination node removed"))?;
        if !node.accepted_sop_classes.contains(&parsed.sop_class_uid) {
            return Err(ApiError::invalid_spec(format!(
                "SOPClassUID '{}' is not accepted by destination '{}'",
                parsed.sop_class_uid, node.id
            )));
        }
        if !node
            .accepted_transfer_syntaxes
            .contains(&parsed.transfer_syntax_uid)
        {
            return Err(ApiError::invalid_spec(format!(
                "TransferSyntaxUID '{}' is not accepted by destination '{}'",
                parsed.transfer_syntax_uid, node.id
            )));
        }

        // Verify source context identity against parent retrieval.
        let ret = st
            .retrievals
            .get(&exp.retrieval_id)
            .ok_or_else(|| ApiError::not_found("parent retrieval missing"))?;
        if parsed.study_instance_uid != ret.study_instance_uid
            || parsed.patient_id != ret.patient_id
            || parsed.issuer_of_patient_id != ret.issuer_of_patient_id
            || parsed.original_attributes != ret.original_attributes
        {
            return Err(ApiError::invalid_spec(
                "serialized object patient/study attributes do not match validated source context",
            ));
        }
        for inp in &ret.inputs {
            if inp
                .expected_sop_instance_uids
                .contains(&parsed.sop_instance_uid)
                || inp.series_instance_uid == parsed.series_instance_uid
            {
                return Err(ApiError::invalid_spec(
                    "source UID reuse is forbidden in PACS exports",
                ));
            }
        }

        let digest = sha256_bytes(bytes);
        if let Some(existing_hash) = &slot.sha256 {
            if existing_hash == &digest {
                return Ok(json!({
                    "exportId": exp.export_id,
                    "slot": slot_index,
                    "bytes": slot.bytes,
                    "sha256": digest,
                    "sopInstanceUid": slot.sop_instance_uid,
                }));
            }
            return Err(ApiError::conflict("slot already contains differing bytes"));
        }

        let stored_hash = self.store_blob(&mut st, owner, bytes)?;
        let exp_mut = st.exports.get_mut(export_id).unwrap();
        let slot_mut = &mut exp_mut.slots[slot_index];
        slot_mut.sha256 = Some(stored_hash.clone());
        slot_mut.bytes = bytes.len() as u64;
        slot_mut.sop_class_uid = Some(parsed.sop_class_uid);
        slot_mut.transfer_syntax_uid = Some(parsed.transfer_syntax_uid);
        slot_mut.source_image_sop_uids = parsed.source_image_sop_uids;
        let resp = json!({
            "exportId": exp_mut.export_id,
            "slot": slot_index,
            "bytes": slot_mut.bytes,
            "sha256": stored_hash,
            "sopInstanceUid": slot_mut.sop_instance_uid,
        });
        self.persist_state(&st)?;
        Ok(resp)
    }

    /// `POST /api/v1/dicom/exports/{id}/seal`
    pub fn seal_export(
        &self,
        owner: &str,
        token: &str,
        export_id: &str,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let mut st = self.state.lock().unwrap();
        let exp = st
            .exports
            .get(export_id)
            .filter(|e| e.owner == owner && !e.deleted)
            .ok_or_else(|| ApiError::not_found("no such export"))?
            .clone();
        if is_expired(&exp.expires_at) {
            return Err(ApiError::expired("export has expired"));
        }
        let ret = st
            .retrievals
            .get(&exp.retrieval_id)
            .ok_or_else(|| ApiError::not_found("parent retrieval missing"))?
            .clone();

        // Replay of an already-sealed export returns its current state idempotently.
        if exp.status == ExportStatus::Sealed {
            let priors = self.prior_deliveries(&st, &exp);
            return Ok(sealed_export_response(&exp, &ret, priors));
        }
        if exp.status != ExportStatus::Staging {
            return Err(ApiError::conflict("export cannot be sealed"));
        }
        if exp.slots.iter().any(|s| s.sha256.is_none()) {
            return Err(ApiError::conflict(
                "all reserved export slots must be uploaded before sealing",
            ));
        }

        let manifest_val = json!({
            "sourceContextDigest": ret.manifest_digest,
            "mapping": exp.mapping,
            "method": exp.method,
            "resultDigest": exp.result_digest,
            "profileRevision": exp.profile_revision,
            "family": exp.family,
            "seriesInstanceUid": exp.series_instance_uid,
            "slots": exp.slots.iter().map(|s| json!({
                "slot": s.slot,
                "sopInstanceUid": s.sop_instance_uid,
                "bytes": s.bytes,
                "sha256": s.sha256,
                "sourceImageSopUids": s.source_image_sop_uids,
            })).collect::<Vec<_>>(),
        });
        let manifest_digest = sha256_json(&manifest_val);

        let exp_mut = st.exports.get_mut(export_id).unwrap();
        exp_mut.status = ExportStatus::Sealed;
        exp_mut.manifest_digest = Some(manifest_digest);
        let sealed = exp_mut.clone();
        self.persist_state(&st)?;
        let priors = self.prior_deliveries(&st, &sealed);
        drop(st);
        self.write_audit(
            owner,
            "export-seal",
            Some(&sealed.node_id),
            Some(&sealed.export_id),
            "sealed",
            None,
        )?;
        Ok(sealed_export_response(&sealed, &ret, priors))
    }

    fn prior_deliveries(&self, st: &PersistedState, exp: &ExportRecord) -> Vec<Value> {
        let mut out = Vec::new();
        for other in st.exports.values() {
            if other.export_id == exp.export_id || other.deleted || other.owner != exp.owner {
                continue;
            }
            if other.source_inventory_digest == exp.source_inventory_digest
                && other.family == exp.family
                && other.destination_identity == exp.destination_identity
            {
                if let Some(tid) = &other.transfer_id {
                    if let Some(t) = st.transfers.get(tid) {
                        out.push(json!({
                            "exportId": other.export_id,
                            "transferId": t.transfer_id,
                            "seriesInstanceUid": other.series_instance_uid,
                            "state": t.state,
                            "createdAt": t.created_at,
                        }));
                    }
                }
            }
        }
        let protected = self.protected.lock().unwrap();
        for rec in protected.iter() {
            if rec.owner == exp.owner
                && rec.source_inventory_digest == exp.source_inventory_digest
                && rec.family == exp.family
                && rec.destination_identity == exp.destination_identity
            {
                out.push(json!({
                    "protectedRecordId": rec.id,
                    "seriesInstanceUid": rec.series_instance_uid,
                    "state": rec.outcome,
                    "createdAt": rec.created_at,
                }));
            }
        }
        out
    }

    /// `POST /api/v1/dicom/transfers`
    pub fn create_delivery_transfer(
        &self,
        owner: &str,
        token: &str,
        key: &str,
        body: &Value,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let obj = body
            .as_object()
            .ok_or_else(|| ApiError::invalid_spec("transfer body must be a JSON object"))?;
        for k in obj.keys() {
            if !matches!(
                k.as_str(),
                "exportId" | "manifestDigest" | "profileRevision"
            ) {
                return Err(ApiError::invalid_spec(format!("unknown field '{k}'")));
            }
        }
        let export_id = obj
            .get("exportId")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("exportId is required"))?;
        let manifest_digest = obj
            .get("manifestDigest")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("manifestDigest is required"))?;
        let profile_revision = obj
            .get("profileRevision")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::invalid_spec("profileRevision is required"))?;

        let req_digest = sha256_json(body);
        if let Some(existing_tid) = self.check_idempotency(owner, "transfers", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(t) = st.transfers.get(&existing_tid) {
                if !t.deleted {
                    if t.state == TransferState::Paused {
                        return Err(ApiError::transfer_paused(
                            "delivery transfer is paused pending operator review",
                        ));
                    }
                    return Ok(delivery_created_response(t));
                }
            }
        }

        let mut st = self.state.lock().unwrap();
        let exp = st
            .exports
            .get(export_id)
            .filter(|e| e.owner == owner && !e.deleted)
            .ok_or_else(|| ApiError::not_found("no such export"))?
            .clone();
        if is_expired(&exp.expires_at) {
            return Err(ApiError::expired("export has expired"));
        }
        if exp.status != ExportStatus::Sealed {
            return Err(ApiError::conflict("export must be sealed before transfer"));
        }
        if exp.manifest_digest.as_deref() != Some(manifest_digest) {
            return Err(ApiError::conflict(
                "manifestDigest does not match sealed export",
            ));
        }

        let (_, node) =
            self.require_grant(owner, &exp.node_id, PacsOperation::Store, Some(&exp.family))?;

        // Return the existing transfer ID for the same sealed export even across distinct keys!
        if let Some(existing_tid) = &exp.transfer_id {
            if let Some(existing_t) = st.transfers.get(existing_tid).cloned() {
                if existing_t.state == TransferState::Paused {
                    return Err(ApiError::transfer_paused(
                        "delivery transfer is paused; operator authorization is required to resume",
                    ));
                }
                let resp = delivery_created_response(&existing_t);
                Self::save_idempotency(
                    &mut st,
                    owner,
                    "transfers",
                    key,
                    &req_digest,
                    existing_tid,
                    &existing_t.expires_at,
                );
                self.persist_state(&st)?;
                return Ok(resp);
            }
        }

        if node.profile_revision != profile_revision
            || node.profile_revision != exp.profile_revision
        {
            return Err(ApiError::profile_changed(
                "destination profileRevision changed; renewed review required",
            ));
        }

        let transfer_id = new_job_id();
        let created = now_utc();
        let objects: Vec<TransferObjectRecord> = exp
            .slots
            .iter()
            .map(|s| TransferObjectRecord {
                slot: s.slot,
                sop_instance_uid: s.sop_instance_uid.clone(),
                status: SlotTransferStatus::Unsent,
                dispatch_intent_persisted: false,
                adapter_operation_id: None,
                adapter_local_id: None,
                warning: None,
                error: None,
            })
            .collect();

        let transfer = TransferRecord {
            transfer_id: transfer_id.clone(),
            owner: owner.to_string(),
            principal: exp.principal.clone(),
            direction: TransferDirection::Delivery,
            resource_id: exp.export_id.clone(),
            node_id: exp.node_id.clone(),
            profile_revision: exp.profile_revision.clone(),
            state: TransferState::Queued,
            sequence: 1,
            created_at: iso(created),
            expires_at: exp.expires_at.clone(),
            cancellation_requested: false,
            objects,
            aggregate_receipt: None,
            verification: VerificationRecord::default(),
            warnings: Vec::new(),
            error: None,
            revision_authorizations: Vec::new(),
            deleted: false,
        };
        let resp = delivery_created_response(&transfer);
        if let Some(e) = st.exports.get_mut(export_id) {
            e.transfer_id = Some(transfer_id.clone());
        }
        Self::save_idempotency(
            &mut st,
            owner,
            "transfers",
            key,
            &req_digest,
            &transfer_id,
            &transfer.expires_at,
        );
        st.transfers.insert(transfer_id.clone(), transfer);
        self.persist_state(&st)?;
        drop(st);
        self.write_audit(
            owner,
            "delivery-create",
            Some(&exp.node_id),
            Some(&transfer_id),
            "queued",
            None,
        )?;
        let _ = self.work_tx.send(WorkItem::Deliver { transfer_id });
        Ok(resp)
    }

    async fn run_delivery(&self, transfer_id: &str) {
        let (owner, node_id, export_id, expected_rev) = {
            let st = self.state.lock().unwrap();
            let Some(t) = st.transfers.get(transfer_id) else {
                return;
            };
            if t.deleted || !matches!(t.state, TransferState::Queued | TransferState::Reconciling) {
                return;
            }
            (
                t.owner.clone(),
                t.node_id.clone(),
                t.resource_id.clone(),
                t.profile_revision.clone(),
            )
        };

        let Some(adapter) = self.adapter(&node_id) else {
            self.pause_transfer(transfer_id);
            return;
        };

        // Check authorization & profile revision before contacting the adapter.
        let authorized_ok = {
            let eligible = self.sessions.is_archive_eligible(&owner, None);
            let st = self.state.lock().unwrap();
            let exp = st.exports.get(&export_id);
            let t = st.transfers.get(transfer_id);
            match (eligible, exp, t) {
                (true, Some(e), Some(tr)) if !e.deleted && !is_expired(&e.expires_at) => match self
                    .require_grant(&owner, &node_id, PacsOperation::Store, Some(&e.family))
                {
                    Ok((_, node)) => {
                        node.profile_revision == expected_rev
                            || tr.revision_authorizations.iter().any(|a| {
                                a.profile_revision == node.profile_revision
                                    && Some(a.manifest_digest.as_str())
                                        == e.manifest_digest.as_deref()
                            })
                    }
                    Err(_) => false,
                },
                _ => false,
            }
        };
        if !authorized_ok {
            self.pause_transfer(transfer_id);
            return;
        }

        // Transition to sending.
        let (slots_to_send, study_uid, series_uid) = {
            let mut st = self.state.lock().unwrap();
            let Some(exp) = st.exports.get(&export_id).cloned() else {
                return;
            };
            let Some(ret) = st.retrievals.get(&exp.retrieval_id).cloned() else {
                return;
            };
            let Some(t) = st.transfers.get_mut(transfer_id) else {
                return;
            };
            t.state = TransferState::Sending;
            t.sequence += 1;
            let pending: Vec<(usize, String, String)> = t
                .objects
                .iter()
                .filter(|o| o.status == SlotTransferStatus::Unsent)
                .filter_map(|o| {
                    exp.slots
                        .get(o.slot)
                        .and_then(|s| s.sha256.clone())
                        .map(|h| (o.slot, o.sop_instance_uid.clone(), h))
                })
                .collect();
            let snap = t.clone();
            let _ = self.persist_state(&st);
            drop(st);
            self.emit_transfer_state(&snap, false);
            (pending, ret.study_instance_uid, exp.series_instance_uid)
        };

        let mut last_op_id: Option<String> = None;
        for (slot, sop_uid, hash) in slots_to_send {
            // Recheck cancellation, eligibility, grant & profile revision before EVERY slot!
            if self.is_transfer_cancelled_or_paused(transfer_id) {
                break;
            }
            let still_ok = {
                let eligible = self.sessions.is_archive_eligible(&owner, None);
                let node_rev = self.node_config(&node_id).map(|n| n.profile_revision);
                let st = self.state.lock().unwrap();
                let exp = st.exports.get(&export_id);
                let t = st.transfers.get(transfer_id);
                eligible
                    && exp.is_some_and(|e| {
                        self.require_grant(&owner, &node_id, PacsOperation::Store, Some(&e.family))
                            .is_ok()
                            && node_rev.as_deref().is_some_and(|rev| {
                                rev == e.profile_revision
                                    || t.is_some_and(|tr| {
                                        tr.revision_authorizations.iter().any(|a| {
                                            a.profile_revision == rev
                                                && Some(a.manifest_digest.as_str())
                                                    == e.manifest_digest.as_deref()
                                        })
                                    })
                            })
                    })
            };
            if !still_ok {
                self.pause_transfer(transfer_id);
                return;
            }

            // Persist dispatch intent BEFORE contacting the adapter!
            {
                let mut st = self.state.lock().unwrap();
                if let Some(t) = st.transfers.get_mut(transfer_id) {
                    if let Some(o) = t.objects.iter_mut().find(|o| o.slot == slot) {
                        o.dispatch_intent_persisted = true;
                    }
                    if self.persist_state(&st).is_err() {
                        return;
                    }
                }
            }

            let blob_bytes = match fs::read(self.blobs_dir.join(&hash)) {
                Ok(b) => b,
                Err(_) => {
                    self.pause_transfer(transfer_id);
                    return;
                }
            };

            let receipt = match adapter.store_object(slot, &sop_uid, &blob_bytes).await {
                Ok(r) => r,
                Err(err) => super::adapter::StoreReceipt {
                    outcome: StoreSlotOutcome::Unknown,
                    adapter_operation_id: None,
                    adapter_local_id: None,
                    warning: None,
                    error: Some(err),
                },
            };

            if let Some(op) = &receipt.adapter_operation_id {
                last_op_id = Some(op.clone());
            }

            let snap = {
                let mut st = self.state.lock().unwrap();
                let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                    if let Some(o) = t.objects.iter_mut().find(|o| o.slot == slot) {
                        o.status = match receipt.outcome {
                            StoreSlotOutcome::Accepted => SlotTransferStatus::Accepted,
                            StoreSlotOutcome::AcceptedWithWarning => {
                                SlotTransferStatus::AcceptedWithWarning
                            }
                            StoreSlotOutcome::Rejected => SlotTransferStatus::Rejected,
                            StoreSlotOutcome::Unknown => SlotTransferStatus::Unknown,
                        };
                        o.adapter_operation_id = receipt.adapter_operation_id.clone();
                        o.adapter_local_id = receipt.adapter_local_id.clone();
                        o.warning = receipt.warning.clone();
                        o.error = receipt.error.clone();
                    }
                    if let Some(w) = receipt.warning {
                        t.warnings.push(format!("slot {slot}: {w}"));
                    }
                    t.aggregate_receipt = Some(json!({
                        "granularity": "per-object",
                        "adapter": adapter.kind_name(),
                        "operationId": last_op_id,
                    }));
                    t.sequence += 1;
                    Some(t.clone())
                } else {
                    None
                };
                let _ = self.persist_state(&st);
                snap
            };
            if let Some(t) = snap {
                self.emit_transfer_state(&t, false);
            }
        }

        // Optional query verification when destination advertises `query` verification and all accepted.
        let verify_query = {
            let st = self.state.lock().unwrap();
            let all_acc = st.transfers.get(transfer_id).is_some_and(|t| {
                t.objects.iter().all(|o| {
                    matches!(
                        o.status,
                        SlotTransferStatus::Accepted | SlotTransferStatus::AcceptedWithWarning
                    )
                })
            });
            let node_supports = self.node_config(&node_id).is_some_and(|n| {
                n.verification
                    .contains(&super::config::VerificationMethod::Query)
            });
            all_acc && node_supports
        };
        let mut query_evidence = None;
        if verify_query {
            let sops: Vec<String> = {
                let st = self.state.lock().unwrap();
                st.transfers
                    .get(transfer_id)
                    .map(|t| {
                        t.objects
                            .iter()
                            .map(|o| o.sop_instance_uid.clone())
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let mut found = 0usize;
            for sop in &sops {
                if adapter
                    .verify_query(&study_uid, &series_uid, sop)
                    .await
                    .unwrap_or(false)
                {
                    found += 1;
                }
            }
            query_evidence = Some(json!({
                "verifiedAt": iso(now_utc()),
                "source": adapter.kind_name(),
                "expected": sops.len(),
                "found": found,
                "complete": found == sops.len(),
            }));
        }

        // Assign terminal delivery outcome according to protocol precedence.
        let final_snap = {
            let mut st = self.state.lock().unwrap();
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                if t.state != TransferState::Paused {
                    t.state = compute_delivery_outcome(&t.objects, t.cancellation_requested);
                }
                if let Some(ev) = query_evidence {
                    t.verification.query = Some(ev);
                }
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            let _ = self.persist_state(&st);
            snap
        };
        if let Some(t) = final_snap {
            self.emit_transfer_state(&t, true);
            let _ = self.write_audit(
                &owner,
                "delivery-complete",
                Some(&node_id),
                Some(transfer_id),
                &format!("{:?}", t.state).to_lowercase(),
                None,
            );
        }
    }

    /// `GET /api/v1/dicom/transfers/{id}`
    pub fn get_transfer(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let st = self.state.lock().unwrap();
        let t = st
            .transfers
            .get(id)
            .filter(|t| t.owner == owner && !t.deleted)
            .ok_or_else(|| ApiError::not_found("no such transfer"))?;
        if is_expired(&t.expires_at) {
            return Err(ApiError::expired("transfer has expired"));
        }
        Ok(transfer_snapshot(t))
    }

    /// Subscribe to transfer SSE events (`GET /api/v1/dicom/transfers/{id}/events`).
    pub fn subscribe_transfer(
        &self,
        owner: &str,
        token: &str,
        id: &str,
    ) -> Result<(Vec<TransferEvent>, broadcast::Receiver<TransferEvent>), ApiError> {
        self.require_eligible(owner, token)?;
        let snapshot = {
            let st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get(id)
                .filter(|t| t.owner == owner && !t.deleted)
                .ok_or_else(|| ApiError::not_found("no such transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("transfer has expired"));
            }
            t.clone()
        };
        let rx = {
            let mut ch = self.channels.lock().unwrap();
            let tx = ch
                .entry(id.to_string())
                .or_insert_with(|| broadcast::channel(64).0);
            tx.subscribe()
        };
        let mut replay = vec![TransferEvent {
            name: "state",
            data: transfer_snapshot(&snapshot),
        }];
        if snapshot.state.is_terminal_or_paused() {
            replay.push(TransferEvent {
                name: "done",
                data: transfer_snapshot(&snapshot),
            });
        }
        Ok((replay, rx))
    }

    fn emit_transfer_state(&self, t: &TransferRecord, is_done: bool) {
        let ch = self.channels.lock().unwrap();
        if let Some(tx) = ch.get(&t.transfer_id) {
            let snap = transfer_snapshot(t);
            let _ = tx.send(TransferEvent {
                name: "state",
                data: snap.clone(),
            });
            if is_done {
                let _ = tx.send(TransferEvent {
                    name: "done",
                    data: snap,
                });
            }
        }
    }

    /// `POST /api/v1/dicom/transfers/{id}/cancel`
    pub fn cancel_transfer(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let (snap, emit_done) = {
            let mut st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get_mut(id)
                .filter(|t| t.owner == owner && !t.deleted)
                .ok_or_else(|| ApiError::not_found("no such transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("transfer has expired"));
            }
            let mut emit_done = false;
            if !t.cancellation_requested {
                t.cancellation_requested = true;
                if t.state == TransferState::Queued {
                    t.state = TransferState::Cancelled;
                    emit_done = true;
                    if t.direction == TransferDirection::Retrieval {
                        let rid = t.resource_id.clone();
                        if let Some(r) = st.retrievals.get_mut(&rid) {
                            r.status = RetrievalStatus::Cancelled;
                        }
                    }
                }
                let t = st.transfers.get_mut(id).unwrap();
                t.sequence += 1;
                self.persist_state(&st)?;
            }
            (st.transfers.get(id).unwrap().clone(), emit_done)
        };
        if emit_done {
            self.emit_transfer_state(&snap, true);
        }
        self.write_audit(
            owner,
            "transfer-cancel",
            Some(&snap.node_id),
            Some(id),
            "ok",
            None,
        )?;
        Ok(transfer_snapshot(&snap))
    }

    /// `POST /api/v1/dicom/transfers/{id}/retry`
    pub async fn retry_transfer(
        &self,
        owner: &str,
        token: &str,
        id: &str,
        key: &str,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        let req_digest = sha256_json(&json!({ "transferId": id }));
        if let Some(existing_id) =
            self.check_idempotency(owner, &format!("retry:{id}"), key, &req_digest)?
        {
            let st = self.state.lock().unwrap();
            if let Some(t) = st.transfers.get(&existing_id) {
                if !t.deleted {
                    if t.state == TransferState::Paused {
                        return Err(ApiError::transfer_paused(
                            "delivery transfer is paused pending operator review",
                        ));
                    }
                    return Ok(transfer_snapshot(t));
                }
            }
        }

        let (direction, node_id, resource_id, state, expected_rev) = {
            let st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get(id)
                .filter(|t| t.owner == owner && !t.deleted)
                .ok_or_else(|| ApiError::not_found("no such transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("transfer has expired"));
            }
            (
                t.direction,
                t.node_id.clone(),
                t.resource_id.clone(),
                t.state,
                t.profile_revision.clone(),
            )
        };

        match direction {
            TransferDirection::Retrieval => {
                if !matches!(state, TransferState::Failed | TransferState::Cancelled) {
                    let st = self.state.lock().unwrap();
                    return Ok(transfer_snapshot(st.transfers.get(id).unwrap()));
                }
                let (_, node) =
                    self.require_grant(owner, &node_id, PacsOperation::Retrieve, None)?;
                if node.profile_revision != expected_rev {
                    return Err(ApiError::profile_changed(
                        "node profileRevision changed; start a fresh search",
                    ));
                }
                // Recheck frozen inventory against remote archive before retrying.
                let adapter = self
                    .adapter(&node_id)
                    .ok_or_else(|| ApiError::runner_unavailable("adapter unavailable"))?;
                let (study_uid, expected_series): (String, Vec<(String, Vec<String>)>) = {
                    let st = self.state.lock().unwrap();
                    let r = st.retrievals.get(&resource_id).unwrap();
                    (
                        r.study_instance_uid.clone(),
                        r.inputs
                            .iter()
                            .map(|i| {
                                (
                                    i.series_instance_uid.clone(),
                                    i.expected_sop_instance_uids.clone(),
                                )
                            })
                            .collect(),
                    )
                };
                for (series_uid, expected_uids) in expected_series {
                    let live = adapter
                        .series_inventory(&study_uid, &series_uid)
                        .await
                        .map_err(ApiError::runner_unavailable)?;
                    if live != expected_uids {
                        return Err(ApiError::conflict(
                            "remote series inventory changed since retrieval was frozen; start a fresh search",
                        ));
                    }
                }
                let snap = {
                    let mut st = self.state.lock().unwrap();
                    if let Some(r) = st.retrievals.get_mut(&resource_id) {
                        r.status = RetrievalStatus::Queued;
                        r.error = None;
                    }
                    let t = st.transfers.get_mut(id).unwrap();
                    t.state = TransferState::Queued;
                    t.cancellation_requested = false;
                    t.error = None;
                    t.sequence += 1;
                    let expires = t.expires_at.clone();
                    let snap = transfer_snapshot(t);
                    Self::save_idempotency(
                        &mut st,
                        owner,
                        &format!("retry:{id}"),
                        key,
                        &req_digest,
                        id,
                        &expires,
                    );
                    self.persist_state(&st)?;
                    snap
                };
                let _ = self.work_tx.send(WorkItem::Retrieve {
                    transfer_id: id.to_string(),
                });
                Ok(snap)
            }
            TransferDirection::Delivery => {
                if state == TransferState::Paused {
                    return Err(ApiError::transfer_paused(
                        "delivery transfer is paused; operator authorization is required to resume",
                    ));
                }
                let exp_family = {
                    let st = self.state.lock().unwrap();
                    st.exports
                        .get(&resource_id)
                        .map(|e| e.family.clone())
                        .ok_or_else(|| ApiError::not_found("parent export missing"))?
                };
                let (_, node) =
                    self.require_grant(owner, &node_id, PacsOperation::Store, Some(&exp_family))?;
                if node.profile_revision != expected_rev {
                    self.pause_transfer(id);
                    return Err(ApiError::transfer_paused(
                        "destination profileRevision changed; delivery paused pending operator review",
                    ));
                }
                let snap = {
                    let mut st = self.state.lock().unwrap();
                    let t = st.transfers.get_mut(id).unwrap();
                    if t.objects
                        .iter()
                        .any(|o| o.status == SlotTransferStatus::Unknown)
                    {
                        return Err(ApiError::conflict(
                            "cannot retry delivery while any slot has an unknown outcome; operator reconciliation required",
                        ));
                    }
                    if t.state == TransferState::Accepted {
                        return Ok(transfer_snapshot(t));
                    }
                    // Reset only unsent or definitively rejected slots for retry.
                    for o in &mut t.objects {
                        if o.status == SlotTransferStatus::Rejected {
                            o.status = SlotTransferStatus::Unsent;
                            o.dispatch_intent_persisted = false;
                            o.error = None;
                        }
                    }
                    t.state = TransferState::Queued;
                    t.cancellation_requested = false;
                    t.sequence += 1;
                    let expires = t.expires_at.clone();
                    let snap = transfer_snapshot(t);
                    Self::save_idempotency(
                        &mut st,
                        owner,
                        &format!("retry:{id}"),
                        key,
                        &req_digest,
                        id,
                        &expires,
                    );
                    self.persist_state(&st)?;
                    snap
                };
                let _ = self.work_tx.send(WorkItem::Deliver {
                    transfer_id: id.to_string(),
                });
                Ok(snap)
            }
        }
    }

    /// `DELETE /api/v1/dicom/searches/{id}` (leaves existing retrievals intact).
    pub fn delete_search(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.mark_search_deleted(owner, id)?;
        self.write_audit(owner, "delete-search", None, Some(id), "deleted", None)?;
        Ok(json!({ "status": "deleting" }))
    }

    fn mark_search_deleted(&self, owner: &str, id: &str) -> Result<(), ApiError> {
        let mut st = self.state.lock().unwrap();
        let s = st
            .searches
            .get_mut(id)
            .filter(|s| s.owner == owner && !s.deleted)
            .ok_or_else(|| ApiError::not_found("no such search"))?;
        s.deleted = true;
        s.studies.clear();
        self.persist_state(&st)
    }

    /// `DELETE /api/v1/dicom/retrievals/{id}`
    pub fn delete_retrieval(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.mark_retrieval_deleted(owner, id, false)?;
        let _ = self.work_tx.send(WorkItem::Cleanup);
        self.write_audit(owner, "delete-retrieval", None, Some(id), "deleting", None)?;
        Ok(json!({ "status": "deleting" }))
    }

    fn mark_retrieval_deleted(
        &self,
        owner: &str,
        id: &str,
        ignore_missing: bool,
    ) -> Result<(), ApiError> {
        let dependent_exports: Vec<String> = {
            let st = self.state.lock().unwrap();
            st.exports
                .values()
                .filter(|e| e.retrieval_id == id && e.owner == owner && !e.deleted)
                .map(|e| e.export_id.clone())
                .collect()
        };
        for exp_id in dependent_exports {
            self.mark_export_deleted(owner, &exp_id, true)?;
        }
        let mut st = self.state.lock().unwrap();
        let Some(ret) = st
            .retrievals
            .get_mut(id)
            .filter(|r| r.owner == owner && !r.deleted)
        else {
            if ignore_missing {
                return Ok(());
            }
            return Err(ApiError::not_found("no such retrieval"));
        };
        ret.deleted = true;
        let node_id = ret.node_id.clone();
        let tid = ret.transfer_id.clone();
        let mut local_ids = Vec::new();
        let mut blob_hashes = Vec::new();
        for inp in &ret.inputs {
            for obj in &inp.objects {
                if let Some(lid) = &obj.adapter_local_id {
                    local_ids.push(lid.clone());
                }
                blob_hashes.push(obj.sha256.clone());
            }
        }
        if let Some(t) = st.transfers.get_mut(&tid) {
            t.cancellation_requested = true;
            t.deleted = true;
        }
        st.pending_cleanups.push(PendingCleanup {
            id: new_job_id(),
            node_id: Some(node_id),
            adapter_local_ids: local_ids,
            blob_hashes,
            created_at: iso(now_utc()),
        });
        self.persist_state(&st)
    }

    /// `DELETE /api/v1/dicom/exports/{id}`
    pub fn delete_export(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.mark_export_deleted(owner, id, false)?;
        let _ = self.work_tx.send(WorkItem::Cleanup);
        self.write_audit(owner, "delete-export", None, Some(id), "deleting", None)?;
        Ok(json!({ "status": "deleting" }))
    }

    fn mark_export_deleted(
        &self,
        owner: &str,
        id: &str,
        ignore_missing: bool,
    ) -> Result<(), ApiError> {
        let mut st = self.state.lock().unwrap();
        let Some(exp) = st
            .exports
            .get(id)
            .filter(|e| e.owner == owner && !e.deleted)
            .cloned()
        else {
            if ignore_missing {
                return Ok(());
            }
            return Err(ApiError::not_found("no such export"));
        };

        // Before purging any dispatched export, persist a separate protected delivery record!
        let mut adapter_local_ids = Vec::new();
        if let Some(tid) = &exp.transfer_id {
            if let Some(t) = st.transfers.get(tid).cloned() {
                for o in &t.objects {
                    if let Some(lid) = &o.adapter_local_id {
                        adapter_local_ids.push(lid.clone());
                    }
                }
                let dispatched = t.objects.iter().any(|o| o.dispatch_intent_persisted)
                    || !matches!(t.state, TransferState::Queued);
                if dispatched {
                    let prevention_secs = self
                        .config
                        .lock()
                        .unwrap()
                        .cleanup
                        .duplicate_prevention_seconds;
                    let unresolved = matches!(
                        t.state,
                        TransferState::Unknown
                            | TransferState::Partial
                            | TransferState::Paused
                            | TransferState::Sending
                            | TransferState::Reconciling
                    );
                    let prevent_until = if unresolved {
                        None
                    } else {
                        Some(iso(
                            now_utc() + chrono::Duration::seconds(prevention_secs as i64)
                        ))
                    };
                    let rec = ProtectedDeliveryRecord {
                        id: new_job_id(),
                        owner: exp.owner.clone(),
                        principal: exp.principal.clone(),
                        natural_key_digest: exp.natural_key_digest.clone(),
                        source_inventory_digest: exp.source_inventory_digest.clone(),
                        request_key_digest: exp.request_key_digest.clone(),
                        destination_identity: exp.destination_identity.clone(),
                        family: exp.family.clone(),
                        series_instance_uid: exp.series_instance_uid.clone(),
                        sop_instance_uids: exp
                            .slots
                            .iter()
                            .map(|s| s.sop_instance_uid.clone())
                            .collect(),
                        operation_ids: t
                            .objects
                            .iter()
                            .filter_map(|o| o.adapter_operation_id.clone())
                            .collect(),
                        slots: t.objects.clone(),
                        outcome: t.state,
                        remediation_status: if unresolved {
                            "requires-operator-review".into()
                        } else {
                            "closed".into()
                        },
                        created_at: iso(now_utc()),
                        prevent_until,
                    };
                    let mut prot = self.protected.lock().unwrap();
                    prot.push(rec);
                    self.persist_protected(&prot)?;
                }
            }
        }

        let exp_mut = st.exports.get_mut(id).unwrap();
        exp_mut.deleted = true;
        let blob_hashes: Vec<String> = exp_mut
            .slots
            .iter()
            .filter_map(|s| s.sha256.clone())
            .collect();
        if let Some(tid) = &exp.transfer_id {
            if let Some(t) = st.transfers.get_mut(tid) {
                t.cancellation_requested = true;
                t.deleted = true;
            }
        }
        st.pending_cleanups.push(PendingCleanup {
            id: new_job_id(),
            node_id: Some(exp.node_id),
            adapter_local_ids,
            blob_hashes,
            created_at: iso(now_utc()),
        });
        self.persist_state(&st)
    }

    /// Runs scheduled expiry sweep (accessible in tests too).
    pub async fn sweep_expired(&self) {
        let (exp_searches, exp_retrievals, exp_exports) = {
            let st = self.state.lock().unwrap();
            (
                st.searches
                    .values()
                    .filter(|s| !s.deleted && is_expired(&s.expires_at))
                    .map(|s| (s.owner.clone(), s.search_id.clone()))
                    .collect::<Vec<_>>(),
                st.retrievals
                    .values()
                    .filter(|r| !r.deleted && is_expired(&r.expires_at))
                    .map(|r| (r.owner.clone(), r.retrieval_id.clone()))
                    .collect::<Vec<_>>(),
                st.exports
                    .values()
                    .filter(|e| !e.deleted && is_expired(&e.expires_at))
                    .map(|e| (e.owner.clone(), e.export_id.clone()))
                    .collect::<Vec<_>>(),
            )
        };
        for (owner, id) in exp_exports {
            let _ = self.mark_export_deleted(&owner, &id, true);
        }
        for (owner, id) in exp_retrievals {
            let _ = self.mark_retrieval_deleted(&owner, &id, true);
        }
        for (owner, id) in exp_searches {
            let _ = self.mark_search_deleted(&owner, &id);
        }
        // Purge expired idempotency bindings.
        let mut st = self.state.lock().unwrap();
        let before = st.idempotency.len();
        st.idempotency.retain(|_, v| !is_expired(&v.expires_at));
        if st.idempotency.len() != before {
            let _ = self.persist_state(&st);
        }
    }

    /// Executes pending durable cleanups across both local ref-counted blob
    /// storage and private adapter stores (Orthanc). Retries until confirmed.
    pub async fn run_cleanups(&self) {
        let items = {
            let st = self.state.lock().unwrap();
            st.pending_cleanups.clone()
        };
        if items.is_empty() {
            return;
        }
        let mut completed_ids = Vec::new();
        for item in items {
            let mut adapter_ok = true;
            if let (Some(node_id), false) = (&item.node_id, item.adapter_local_ids.is_empty()) {
                if let Some(adapter) = self.adapter(node_id) {
                    if adapter.delete_local(&item.adapter_local_ids).await.is_err() {
                        adapter_ok = false;
                    }
                }
            }
            if !adapter_ok {
                continue;
            }
            // Decrement ref counts and remove physical blob files only at ref count 0.
            let mut st = self.state.lock().unwrap();
            for hash in &item.blob_hashes {
                if let Some(count) = st.blob_refs.get_mut(hash) {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        st.blob_refs.remove(hash);
                        let _ = fs::remove_file(self.blobs_dir.join(hash));
                    }
                }
            }
            completed_ids.push(item.id.clone());
            st.pending_cleanups.retain(|c| c.id != item.id);
            let _ = self.persist_state(&st);
        }
        if !completed_ids.is_empty() {
            let _ = self.write_audit(
                "gateway",
                "cleanup-confirmed",
                None,
                None,
                &format!("purged:{}", completed_ids.len()),
                None,
            );
        }
    }

    /// Lists all protected delivery records (for operator inspection and tests).
    pub fn protected_deliveries(&self) -> Vec<ProtectedDeliveryRecord> {
        self.protected.lock().unwrap().clone()
    }

    pub fn audit_path(&self) -> &Path {
        &self.audit_path
    }
}

/// Terminal delivery outcome precedence (docs/architecture/pacs-transfer-protocol.md):
/// 1. Any slot `unknown` -> `unknown` (including alongside rejection)
/// 2. All slots `accepted` / `accepted_with_warning` -> `accepted`
/// 3. Some slots `accepted` / `accepted_with_warning` -> `partial`
/// 4. No acceptance and cancellation requested -> `cancelled`
/// 5. Otherwise -> `failed`
pub fn compute_delivery_outcome(
    objects: &[TransferObjectRecord],
    cancellation_requested: bool,
) -> TransferState {
    if objects
        .iter()
        .any(|o| o.status == SlotTransferStatus::Unknown)
    {
        return TransferState::Unknown;
    }
    let accepted = objects
        .iter()
        .filter(|o| {
            matches!(
                o.status,
                SlotTransferStatus::Accepted | SlotTransferStatus::AcceptedWithWarning
            )
        })
        .count();
    if !objects.is_empty() && accepted == objects.len() {
        return TransferState::Accepted;
    }
    if accepted > 0 {
        return TransferState::Partial;
    }
    if cancellation_requested {
        return TransferState::Cancelled;
    }
    TransferState::Failed
}

fn search_response(rec: &SearchRecord) -> Value {
    json!({
        "searchId": rec.search_id,
        "nodeId": rec.node_id,
        "profileRevision": rec.profile_revision,
        "expiresAt": rec.expires_at,
        "studies": rec.studies.iter().map(|s| json!({
            "studyHandle": s.study_handle,
            "studyInstanceUid": s.study_instance_uid,
            "reviewMetadata": {
                "patientId": s.patient_id,
                "issuerOfPatientId": s.issuer_of_patient_id,
                "patientName": s.original_attributes.patient_name,
                "patientBirthDate": s.original_attributes.patient_birth_date,
                "patientSex": s.original_attributes.patient_sex,
                "accessionNumber": s.original_attributes.accession_number,
                "studyDate": s.study_date,
                "studyDescription": s.study_description,
            },
            "series": s.series,
        })).collect::<Vec<_>>(),
    })
}

fn retrieval_manifest_value(ret: &RetrievalRecord, digest: Option<&str>) -> Value {
    json!({
        "manifestDigest": digest,
        "retrievalId": ret.retrieval_id,
        "nodeId": ret.node_id,
        "profileRevision": ret.profile_revision,
        "destinationIdentity": ret.destination_identity,
        "patientId": ret.patient_id,
        "issuerOfPatientId": ret.issuer_of_patient_id,
        "studyInstanceUid": ret.study_instance_uid,
        "originalAttributes": ret.original_attributes,
        "inputs": ret.inputs.iter().map(|inp| json!({
            "role": inp.role,
            "seriesInstanceUid": inp.series_instance_uid,
            "expectedSopInstanceUids": inp.expected_sop_instance_uids,
            "receivedSopInstanceUids": inp.received_sop_instance_uids,
            "objects": inp.objects.iter().map(|o| json!({
                "objectId": o.object_id,
                "bytes": o.bytes,
                "sha256": o.sha256,
                "seriesInstanceUid": o.series_instance_uid,
                "sopClassUid": o.sop_class_uid,
                "sopInstanceUid": o.sop_instance_uid,
                "frameOfReferenceUid": o.frame_of_reference_uid,
                "transferSyntaxUid": o.transfer_syntax_uid,
                "frames": o.frames,
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    })
}

fn export_reservation_response(exp: &ExportRecord) -> Value {
    json!({
        "exportId": exp.export_id,
        "retrievalId": exp.retrieval_id,
        "nodeId": exp.node_id,
        "profileRevision": exp.profile_revision,
        "family": exp.family,
        "status": exp.status,
        "seriesInstanceUid": exp.series_instance_uid,
        "slots": exp.slots.iter().map(|s| json!({
            "slot": s.slot,
            "sopInstanceUid": s.sop_instance_uid,
        })).collect::<Vec<_>>(),
        "expiresAt": exp.expires_at,
    })
}

fn sealed_export_response(exp: &ExportRecord, ret: &RetrievalRecord, priors: Vec<Value>) -> Value {
    json!({
        "exportId": exp.export_id,
        "status": exp.status,
        "manifestDigest": exp.manifest_digest,
        "nodeId": exp.node_id,
        "profileRevision": exp.profile_revision,
        "family": exp.family,
        "seriesInstanceUid": exp.series_instance_uid,
        "objectCount": exp.slots.len(),
        "reviewMetadata": {
            "patientId": ret.patient_id,
            "issuerOfPatientId": ret.issuer_of_patient_id,
            "patientName": ret.original_attributes.patient_name,
            "patientBirthDate": ret.original_attributes.patient_birth_date,
            "patientSex": ret.original_attributes.patient_sex,
            "accessionNumber": ret.original_attributes.accession_number,
            "studyInstanceUid": ret.study_instance_uid,
        },
        "priorDeliveries": priors,
        "expiresAt": exp.expires_at,
    })
}

fn delivery_created_response(t: &TransferRecord) -> Value {
    json!({
        "transferId": t.transfer_id,
        "exportId": t.resource_id,
        "direction": t.direction,
        "state": t.state,
        "sequence": t.sequence,
        "expiresAt": t.expires_at,
    })
}

fn transfer_snapshot(t: &TransferRecord) -> Value {
    let unsent = t
        .objects
        .iter()
        .filter(|o| o.status == SlotTransferStatus::Unsent)
        .count();
    let accepted = t
        .objects
        .iter()
        .filter(|o| o.status == SlotTransferStatus::Accepted)
        .count();
    let accepted_with_warning = t
        .objects
        .iter()
        .filter(|o| o.status == SlotTransferStatus::AcceptedWithWarning)
        .count();
    let rejected = t
        .objects
        .iter()
        .filter(|o| o.status == SlotTransferStatus::Rejected)
        .count();
    let unknown = t
        .objects
        .iter()
        .filter(|o| o.status == SlotTransferStatus::Unknown)
        .count();
    json!({
        "transferId": t.transfer_id,
        "direction": t.direction,
        "resourceId": t.resource_id,
        "nodeId": t.node_id,
        "profileRevision": t.profile_revision,
        "state": t.state,
        "sequence": t.sequence,
        "expiresAt": t.expires_at,
        "cancellationRequested": t.cancellation_requested,
        "counts": {
            "total": t.objects.len(),
            "unsent": unsent,
            "accepted": accepted,
            "acceptedWithWarning": accepted_with_warning,
            "rejected": rejected,
            "unknown": unknown,
        },
        "objects": t.objects.iter().map(|o| json!({
            "slot": o.slot,
            "sopInstanceUid": o.sop_instance_uid,
            "status": o.status,
            "dispatchIntentPersisted": o.dispatch_intent_persisted,
            "adapterOperationId": o.adapter_operation_id,
            "warning": o.warning,
            "error": o.error,
        })).collect::<Vec<_>>(),
        "aggregateReceipt": t.aggregate_receipt,
        "verification": t.verification,
        "warnings": t.warnings,
        "error": t.error,
    })
}
