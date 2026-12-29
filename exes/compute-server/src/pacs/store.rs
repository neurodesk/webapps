//! Durable state, authorization grants, dedicated transfer worker queue,
//! serialized ref-counted staging blobs, protected delivery records, cleanup
//! queue and audit log for the paired PACS gateway.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::api::{hex_digest, new_job_id, ApiError, SubmissionLocks};
use crate::auth::Sessions;

use super::adapter::{
    MemoryPacs, NodeAdapter, RemoteSeriesSummary, RemoteStudySummary, SearchFilters,
    StoreSlotOutcome,
};
use super::config::{PacsConfig, PacsNodeConfig, PacsOperation};
use super::dicom::{
    is_allowed_derived_mr_nested_tag, is_allowed_derived_mr_tag, is_allowed_seg_nested_tag,
    is_allowed_seg_tag, is_allowed_sr_nested_tag, is_allowed_sr_tag, is_valid_uid, item_ascii,
    item_ds_vec, item_f64, item_seq, item_u16, item_u16_vec, item_u32_vec, new_dicom_uid,
    parse_dicom, DicomItem, FrameGeometry, OriginalAttributes, ParsedDicom,
    SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE, SOP_MR_IMAGE_STORAGE, SOP_SEG_STORAGE,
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
    pub fn allows_identity(
        &self,
        patient_id: &str,
        study_uid: &str,
        modalities: &[String],
    ) -> bool {
        if self.allow_all_studies {
            return true;
        }
        let has_any = !self.patient_ids.is_empty()
            || !self.study_instance_uids.is_empty()
            || !self.modalities.is_empty();
        if !has_any {
            return false;
        }
        let patient_ok =
            self.patient_ids.is_empty() || self.patient_ids.iter().any(|p| p == patient_id);
        let study_ok = self.study_instance_uids.is_empty()
            || self.study_instance_uids.iter().any(|u| u == study_uid);
        let mod_ok = self.modalities.is_empty()
            || modalities.iter().any(|m| {
                self.modalities
                    .iter()
                    .any(|allowed| allowed.eq_ignore_ascii_case(m))
            });
        patient_ok && study_ok && mod_ok
    }

    pub fn allows_study(&self, study: &RemoteStudySummary) -> bool {
        let mods: Vec<String> = study.series.iter().map(|s| s.modality.clone()).collect();
        self.allows_identity(&study.patient_id, &study.study_instance_uid, &mods)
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
        if let Some(m) = filters
            .modality
            .as_deref()
            .filter(|s| !s.is_empty() && !s.contains('*') && !s.contains('?'))
        {
            if !self.modalities.is_empty()
                && !self.modalities.iter().any(|a| a.eq_ignore_ascii_case(m))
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSeriesEntry {
    pub series_id: String,
    pub series_instance_uid: String,
    pub modality: String,
    pub series_description: String,
    pub series_number: Option<i32>,
    pub instance_count: Option<usize>,
}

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slice_thickness: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spacing_between_slices: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter_local_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievalInputRecord {
    pub role: String,
    pub series_instance_uid: String,
    #[serde(default)]
    pub modality: String,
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
    #[serde(default)]
    identity_established: bool,
    status: RetrievalStatus,
    created_at: String,
    expires_at: String,
    inputs: Vec<RetrievalInputRecord>,
    manifest_digest: Option<String>,
    error: Option<ErrorDetail>,
}

impl RetrievalRecord {
    fn modalities(&self) -> Vec<String> {
        self.inputs
            .iter()
            .map(|i| i.modality.clone())
            .filter(|m| !m.is_empty())
            .collect()
    }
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    segment_numbers: Vec<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReferencedSegRecord {
    export_id: String,
    series_instance_uid: String,
    sop_instance_uid: String,
    #[serde(default)]
    destination_identity: String,
    #[serde(default)]
    manifest_digest: String,
    #[serde(default)]
    segment_numbers: Vec<u16>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    referenced_seg: Option<ReferencedSegRecord>,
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

    pub fn is_active(self) -> bool {
        matches!(
            self,
            TransferState::Queued
                | TransferState::Receiving
                | TransferState::Validating
                | TransferState::Sending
                | TransferState::Reconciling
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
    #[serde(default)]
    operator_authorized_resume: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdempotencyBinding {
    request_digest: String,
    resource_id: String,
    expires_at: String,
}

/// PHI-free tombstone retained ONLY while an expired resource awaits final
/// purge, so its owner receives `410 expired` until cleanup completes and `404`
/// afterwards (foreign owners always receive `404`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpiredTombstone {
    owner: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingCleanup {
    id: String,
    #[serde(default)]
    owner: String,
    node_id: Option<String>,
    adapter_local_ids: Vec<String>,
    blob_hashes: Vec<String>,
    #[serde(default)]
    estimated_bytes: u64,
    #[serde(default)]
    tombstone_keys: Vec<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transfer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer_confirmation: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedState {
    searches: BTreeMap<String, SearchRecord>,
    retrievals: BTreeMap<String, RetrievalRecord>,
    exports: BTreeMap<String, ExportRecord>,
    transfers: BTreeMap<String, TransferRecord>,
    idempotency: BTreeMap<String, IdempotencyBinding>,
    #[serde(default)]
    expired_tombstones: BTreeMap<String, ExpiredTombstone>,
    pending_cleanups: Vec<PendingCleanup>,
    blob_refs: BTreeMap<String, u64>,
    #[serde(default)]
    pending_unlinks: BTreeSet<String>,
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

// The flag also identifies this particular worker. A stale guard cannot
// remove a later worker for the same transfer.
type ActiveWorkers = Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>;

struct ActiveTransferGuard {
    active: ActiveWorkers,
    id: String,
    pause_requested: Arc<AtomicBool>,
}

impl ActiveTransferGuard {
    fn release(&self) {
        let mut active = self.active.lock().unwrap();
        if active
            .get(&self.id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.pause_requested))
        {
            active.remove(&self.id);
        }
    }
}

impl Drop for ActiveTransferGuard {
    fn drop(&mut self) {
        self.release();
    }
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
    active_transfers: ActiveWorkers,
    receiver_locks: Mutex<BTreeMap<String, Arc<tokio::sync::RwLock<()>>>>,
    idempotency_locks: SubmissionLocks,
    cleanup_lock: tokio::sync::Mutex<()>,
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

fn approx_eq_slice(a: &[f64], b: &[f64], tol: f64) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| (x - y).abs() <= tol)
}

fn is_valid_dicom_date(s: &str) -> bool {
    if s.len() != 8 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(year) = s[0..4].parse::<i32>() else {
        return false;
    };
    let Ok(month) = s[4..6].parse::<u32>() else {
        return false;
    };
    let Ok(day) = s[6..8].parse::<u32>() else {
        return false;
    };
    year >= 1900 && chrono::NaiveDate::from_ymd_opt(year, month, day).is_some()
}

fn is_valid_dicom_time(s: &str) -> bool {
    let (whole, frac) = s.split_once('.').map_or((s, None), |(w, f)| (w, Some(f)));
    if whole.len() != 6 || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(hour) = whole[0..2].parse::<u32>() else {
        return false;
    };
    let Ok(minute) = whole[2..4].parse::<u32>() else {
        return false;
    };
    let Ok(second) = whole[4..6].parse::<u32>() else {
        return false;
    };
    if hour > 23 || minute > 59 || second > 60 {
        return false;
    }
    match frac {
        None => true,
        Some(f) => !f.is_empty() && f.len() <= 6 && f.bytes().all(|b| b.is_ascii_digit()),
    }
}

impl PacsStore {
    /// Opens durable PACS state for offline CLI operator commands WITHOUT
    /// starting background workers, sweep timers, or startup auto-resume.
    pub fn open_offline(
        data_dir: &Path,
        config: PacsConfig,
        config_path: Option<PathBuf>,
        sessions: Arc<Sessions>,
    ) -> std::io::Result<Arc<Self>> {
        let (store, _rx, _resume) =
            Self::load_core(data_dir, config, config_path, sessions, false)?;
        Ok(store)
    }

    /// Loads durable PACS state, reconciles startup mode/eligibility, and starts
    /// the dedicated PACS transfer worker queue.
    pub fn start(
        data_dir: &Path,
        config: PacsConfig,
        config_path: Option<PathBuf>,
        sessions: Arc<Sessions>,
        sweep_interval: Duration,
    ) -> std::io::Result<Arc<Self>> {
        let (store, mut work_rx, resume_deliveries) =
            Self::load_core(data_dir, config, config_path, sessions, true)?;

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

        let _ = store.work_tx.send(WorkItem::Cleanup);
        for tid in resume_deliveries {
            let _ = store.work_tx.send(WorkItem::Deliver { transfer_id: tid });
        }
        Ok(store)
    }

    fn load_core(
        data_dir: &Path,
        config: PacsConfig,
        config_path: Option<PathBuf>,
        sessions: Arc<Sessions>,
        run_startup_reconcile: bool,
    ) -> std::io::Result<(Arc<Self>, mpsc::UnboundedReceiver<WorkItem>, Vec<String>)> {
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

        let mut resume_deliveries: Vec<String> = Vec::new();
        if run_startup_reconcile {
            let mut state_dirty = false;
            // Reconcile orphaned blob files on disk that have no active refcount
            // (e.g. from a crash during blob write or cleanup unlink).
            if let Ok(entries) = fs::read_dir(&blobs_dir) {
                for entry in entries.flatten() {
                    let fname = entry.file_name().to_string_lossy().to_string();
                    if fname.ends_with(".pending") {
                        let _ = fs::remove_file(entry.path());
                        continue;
                    }
                    if !persisted.blob_refs.contains_key(&fname)
                        && persisted.pending_unlinks.insert(fname)
                    {
                        state_dirty = true;
                    }
                }
            }

            let pairing_mode = sessions.is_pairing_mode();
            for transfer in persisted.transfers.values_mut() {
                if transfer.state.is_active() {
                    let eligible =
                        pairing_mode && sessions.is_archive_eligible(&transfer.owner, None);
                    if !eligible {
                        for obj in &mut transfer.objects {
                            if obj.dispatch_intent_persisted
                                && obj.status == SlotTransferStatus::Unsent
                            {
                                obj.status = SlotTransferStatus::Unknown;
                                obj.error = Some(
                                    "gateway restarted after persisting dispatch intent; reconcile before retry"
                                        .into(),
                                );
                            }
                        }
                        transfer.state = TransferState::Paused;
                        transfer.operator_authorized_resume = false;
                        transfer.sequence += 1;
                        state_dirty = true;
                    } else if transfer.direction == TransferDirection::Delivery {
                        if transfer.operator_authorized_resume {
                            transfer.operator_authorized_resume = false;
                            transfer.state = TransferState::Reconciling;
                            resume_deliveries.push(transfer.transfer_id.clone());
                            state_dirty = true;
                        } else {
                            for obj in &mut transfer.objects {
                                if obj.dispatch_intent_persisted
                                    && obj.status == SlotTransferStatus::Unsent
                                {
                                    obj.status = SlotTransferStatus::Unknown;
                                    obj.error = Some(
                                        "gateway restarted after persisting dispatch intent; reconcile before retry"
                                            .into(),
                                    );
                                }
                            }
                            transfer.state = TransferState::Paused;
                            transfer.sequence += 1;
                            state_dirty = true;
                        }
                    } else {
                        transfer.state = TransferState::Failed;
                        transfer.error = Some(ErrorDetail {
                            code: "interrupted".into(),
                            message:
                                "retrieval interrupted by gateway restart; retry to fetch missing objects"
                                    .into(),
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
        }

        let (work_tx, work_rx) = mpsc::unbounded_channel();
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
            active_transfers: Arc::new(Mutex::new(BTreeMap::new())),
            receiver_locks: Mutex::default(),
            idempotency_locks: SubmissionLocks::default(),
            cleanup_lock: tokio::sync::Mutex::new(()),
            work_tx,
            shutdown,
        });
        Ok((store, work_rx, resume_deliveries))
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
    }

    pub fn max_object_upload_bytes(&self) -> usize {
        let owner_bytes = self.config.lock().unwrap().limits.owner_bytes;
        usize::try_from(owner_bytes).unwrap_or(usize::MAX)
    }

    pub fn memory_backend(&self, key: &str) -> Option<Arc<MemoryPacs>> {
        self.memory_backends.lock().unwrap().get(key).cloned()
    }

    /// Updates a node's private profile revision at runtime (used in tests).
    pub fn update_node_profile_revision(
        &self,
        node_id: &str,
        new_revision: &str,
    ) -> Result<(), ApiError> {
        let dest_identity = {
            let mut cfg = self.config.lock().unwrap();
            let node = cfg
                .nodes
                .iter_mut()
                .find(|n| n.id == node_id)
                .ok_or_else(|| ApiError::not_found("unknown PACS node"))?;
            node.profile_revision = new_revision.to_string();
            node.destination_identity.clone()
        };
        self.pause_active_deliveries_for_node(node_id, new_revision, &dest_identity);
        Ok(())
    }

    fn pause_active_deliveries_for_node(
        &self,
        node_id: &str,
        current_revision: &str,
        current_destination_identity: &str,
    ) {
        let mut st = self.state.lock().unwrap();
        let mut to_emit = Vec::new();
        let mismatched_exports: std::collections::HashSet<String> = st
            .exports
            .values()
            .filter(|e| {
                e.node_id == node_id && e.destination_identity != current_destination_identity
            })
            .map(|e| e.export_id.clone())
            .collect();
        for transfer in st.transfers.values_mut() {
            if transfer.direction == TransferDirection::Delivery
                && transfer.node_id == node_id
                && (transfer.profile_revision != current_revision
                    || mismatched_exports.contains(&transfer.resource_id))
                && transfer.state.is_active()
            {
                // A running worker may still owe us an archive receipt. Keep
                // polling and replay non-terminal until it settles under state.
                if let Some(flag) = self
                    .active_transfers
                    .lock()
                    .unwrap()
                    .get(&transfer.transfer_id)
                {
                    flag.store(true, Ordering::Release);
                    continue;
                }
                transfer.state = TransferState::Paused;
                transfer.sequence += 1;
                to_emit.push(transfer.clone());
            }
        }
        if !to_emit.is_empty() {
            let saved = self.persist_state(&st).is_ok();
            for t in &to_emit {
                if saved {
                    self.emit_transfer_state(t, true);
                } else {
                    self.storage_failure_locked(&mut st, &t.transfer_id, None);
                }
            }
        }
    }

    /// Halts active transfers for an owner when their session disconnects or is revoked.
    pub fn on_owner_disconnected(&self, owner: &str) {
        {
            let mut st = self.state.lock().unwrap();
            let mut to_emit = Vec::new();
            for transfer in st.transfers.values_mut() {
                if transfer.owner == owner && transfer.state.is_active() {
                    if transfer.direction == TransferDirection::Delivery {
                        if let Some(flag) = self
                            .active_transfers
                            .lock()
                            .unwrap()
                            .get(&transfer.transfer_id)
                        {
                            flag.store(true, Ordering::Release);
                            continue;
                        }
                    }
                    transfer.state = TransferState::Paused;
                    transfer.sequence += 1;
                    to_emit.push(transfer.clone());
                }
            }
            if !to_emit.is_empty() {
                let saved = self.persist_state(&st).is_ok();
                for t in &to_emit {
                    if saved {
                        self.emit_transfer_state(t, true);
                    } else {
                        self.storage_failure_locked(&mut st, &t.transfer_id, None);
                    }
                    self.close_channel(&t.transfer_id);
                }
            }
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
        self.write_audit_with_details(
            actor,
            action,
            destination,
            resource_id,
            outcome,
            protected_identifiers,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn write_audit_with_details(
        &self,
        actor: &str,
        action: &str,
        destination: Option<&str>,
        resource_id: Option<&str>,
        outcome: &str,
        protected_identifiers: Option<Value>,
        details: Option<Value>,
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
        if let Some(d) = details {
            entry.as_object_mut().unwrap().insert("details".into(), d);
        }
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

    /// Reloads external `grants.json` and `--pacs-config` (rebuilding adapters
    /// when a node's adapter settings change and pausing deliveries when
    /// `profileRevision` changes). MUST NEVER be called while holding `self.state`!
    fn reload_external_files(&self) {
        {
            let mut grants = self.grants.lock().unwrap();
            if let Ok(bytes) = fs::read(&self.grants_path) {
                if let Ok(disk_grants) = serde_json::from_slice::<Vec<OwnerGrant>>(&bytes) {
                    *grants = disk_grants;
                }
            }
        }
        if let Some(cfg_path) = &self.config_path {
            let mut changed_revs = Vec::new();
            let mut rebuild_nodes: Vec<PacsNodeConfig> = Vec::new();
            let mut valid_node_ids = BTreeSet::new();
            let mut reloaded = false;
            {
                let mut cfg = self.config.lock().unwrap();
                if let Ok(disk_cfg) = PacsConfig::load(cfg_path) {
                    reloaded = true;
                    for new_node in &disk_cfg.nodes {
                        valid_node_ids.insert(new_node.id.clone());
                        match cfg.node(&new_node.id) {
                            Some(old_node) => {
                                if old_node.profile_revision != new_node.profile_revision
                                    || old_node.destination_identity
                                        != new_node.destination_identity
                                {
                                    changed_revs.push((
                                        new_node.id.clone(),
                                        new_node.profile_revision.clone(),
                                        new_node.destination_identity.clone(),
                                    ));
                                }
                                let old_adapter = serde_json::to_vec(&old_node.adapter).ok();
                                let new_adapter = serde_json::to_vec(&new_node.adapter).ok();
                                if old_adapter != new_adapter {
                                    rebuild_nodes.push(new_node.clone());
                                }
                            }
                            None => rebuild_nodes.push(new_node.clone()),
                        }
                    }
                    *cfg = disk_cfg;
                }
            }
            if reloaded && !rebuild_nodes.is_empty() {
                let mut mem_reg = self.memory_backends.lock().unwrap();
                let mut adapters = self.adapters.lock().unwrap();
                for node in rebuild_nodes {
                    match NodeAdapter::from_node(&node, &mut mem_reg) {
                        Ok(adapter) => {
                            adapters.insert(node.id.clone(), adapter);
                        }
                        Err(e) => {
                            tracing::warn!(node = %node.id, error = %e, "failed to rebuild PACS adapter on config reload; removing stale adapter");
                            adapters.remove(&node.id);
                        }
                    }
                }
                adapters.retain(|id, _| valid_node_ids.contains(id));
            }
            for (node_id, new_rev, new_dest_id) in changed_revs {
                self.pause_active_deliveries_for_node(&node_id, &new_rev, &new_dest_id);
            }
        }
    }

    fn node_config_cached(&self, node_id: &str) -> Option<PacsNodeConfig> {
        self.config.lock().unwrap().node(node_id).cloned()
    }

    fn adapter(&self, node_id: &str) -> Option<NodeAdapter> {
        self.adapters.lock().unwrap().get(node_id).cloned()
    }

    // Node aliases for the same private receiver must share a lock.
    fn receiver_lock(&self, key: &str) -> Arc<tokio::sync::RwLock<()>> {
        self.receiver_locks
            .lock()
            .unwrap()
            .entry(key.to_owned())
            .or_default()
            .clone()
    }

    fn receiver_nodes(&self, key: &str) -> BTreeSet<String> {
        self.adapters
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, a)| a.shared_local_store_key().as_deref() == Some(key))
            .map(|(node, _)| node.clone())
            .collect()
    }

    fn try_acquire_active(&self, transfer_id: &str) -> Option<ActiveTransferGuard> {
        let mut active = self.active_transfers.lock().unwrap();
        if active.contains_key(transfer_id) {
            return None;
        }
        let pause_requested = Arc::new(AtomicBool::new(false));
        active.insert(transfer_id.to_string(), pause_requested.clone());
        Some(ActiveTransferGuard {
            active: self.active_transfers.clone(),
            id: transfer_id.to_string(),
            pause_requested,
        })
    }

    // A failed write cannot undo a PACS acceptance. Keep receipts in memory,
    // prevent further dispatch, and expose an explicit failure instead of
    // reporting a result that the next server process cannot recover.
    fn storage_failure_locked(
        &self,
        st: &mut PersistedState,
        id: &str,
        guard: Option<&ActiveTransferGuard>,
    ) {
        if let Some(t) = st.transfers.get_mut(id) {
            let error = ErrorDetail {
                code: "storage-error".into(),
                message: "Could not save PACS transfer state. Restore storage before retry or operator review.".into(),
            };
            if t.direction == TransferDirection::Retrieval {
                t.state = TransferState::Failed;
                if let Some(r) = st.retrievals.get_mut(&t.resource_id) {
                    r.status = RetrievalStatus::Failed;
                    r.manifest_digest = None;
                    r.error = Some(error.clone());
                }
            } else {
                t.state = TransferState::Paused;
            }
            t.error = Some(error);
            t.sequence += 1;
            self.emit_transfer_state(t, true);
        }
        if let Some(g) = guard {
            g.release();
        }
    }

    // Publish and release under the state lock so immediate retries see both.
    fn settle_transfer_locked(
        &self,
        st: &mut PersistedState,
        snap: Option<&TransferRecord>,
        guard: Option<&ActiveTransferGuard>,
    ) -> bool {
        // A deleted transfer can still leave a newly queued cleanup.
        if self.persist_state(st).is_err() {
            if let Some(t) = snap {
                self.storage_failure_locked(st, &t.transfer_id, guard);
            } else if let Some(g) = guard {
                g.release();
            }
            return false;
        }
        if let Some(t) = snap {
            self.emit_transfer_state(t, true);
        }
        if let Some(g) = guard {
            g.release();
        }
        true
    }

    pub fn require_eligible(&self, owner: &str, token: &str) -> Result<(), ApiError> {
        if !self.sessions.is_archive_eligible(owner, Some(token)) {
            return Err(ApiError::not_found("no such endpoint"));
        }
        Ok(())
    }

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
            let accepted_sop_classes: Vec<String> = node
                .accepted_sop_classes
                .iter()
                .filter(|cls| match cls.as_str() {
                    SOP_MR_IMAGE_STORAGE => families.iter().any(|f| f == "derivedMR"),
                    SOP_SEG_STORAGE => families.iter().any(|f| f == "seg"),
                    SOP_COMPREHENSIVE_SR_STORAGE | SOP_ENHANCED_SR_STORAGE => {
                        families.iter().any(|f| f == "sr")
                    }
                    _ => false,
                })
                .cloned()
                .collect();
            nodes.push(json!({
                "id": node.id,
                "profileRevision": node.profile_revision,
                "operations": ops,
                "outputFamilies": families,
                "acceptedSopClasses": accepted_sop_classes,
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

    pub fn grant_owner(&self, grant: OwnerGrant) -> Result<(), ApiError> {
        if !self.sessions.is_archive_eligible(&grant.owner, None) {
            return Err(ApiError::forbidden(
                "owner is ineligible for PACS grants (must be an isolated pairing-mode owner)",
            ));
        }
        self.reload_external_files();
        {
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
        }
        self.write_audit(
            &grant.granted_by,
            "grant-created",
            Some(&grant.node_id),
            Some(&grant.owner),
            "ok",
            None,
        )?;
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|g| !(g.owner == grant.owner && g.node_id == grant.node_id));
        grants.push(grant);
        self.persist_grants(&grants)?;
        Ok(())
    }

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
        let (search_ids, retrieval_ids, export_ids) = {
            let st = self.state.lock().unwrap();
            (
                st.searches
                    .values()
                    .filter(|s| s.owner == owner)
                    .map(|s| s.search_id.clone())
                    .collect::<Vec<_>>(),
                st.retrievals
                    .values()
                    .filter(|r| r.owner == owner)
                    .map(|r| r.retrieval_id.clone())
                    .collect::<Vec<_>>(),
                st.exports
                    .values()
                    .filter(|e| e.owner == owner)
                    .map(|e| e.export_id.clone())
                    .collect::<Vec<_>>(),
            )
        };
        for id in export_ids {
            let _ = self.purge_export_record(owner, &id, true, false);
        }
        for id in retrieval_ids {
            let _ = self.purge_retrieval_record(owner, &id, true, false);
        }
        for id in search_ids {
            let _ = self.purge_search_record(owner, &id, true, false);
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

    pub fn list_all_transfers(&self) -> Vec<Value> {
        let st = self.state.lock().unwrap();
        st.transfers.values().map(transfer_snapshot).collect()
    }

    pub fn authorize_revision(
        &self,
        transfer_id: &str,
        operator: &str,
        reviewed_destination: &str,
    ) -> Result<Value, ApiError> {
        self.reload_external_files();
        if self
            .active_transfers
            .lock()
            .unwrap()
            .contains_key(transfer_id)
        {
            return Err(ApiError::conflict(
                "delivery transfer worker is currently active; wait for it to pause before authorizing",
            ));
        }
        let (node_id, new_rev, current_dest_id, owner) = {
            let st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get(transfer_id)
                .filter(|t| t.direction == TransferDirection::Delivery)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            if t.state != TransferState::Paused {
                return Err(ApiError::conflict("transfer is not paused"));
            }
            let node = self
                .node_config_cached(&t.node_id)
                .ok_or_else(|| ApiError::not_found("node no longer configured"))?;
            let exp = st
                .exports
                .get(&t.resource_id)
                .ok_or_else(|| ApiError::not_found("parent export missing"))?;
            if exp.destination_identity != node.destination_identity
                || exp.referenced_seg.as_ref().is_some_and(|s| {
                    !s.destination_identity.is_empty()
                        && s.destination_identity != node.destination_identity
                })
            {
                return Err(ApiError::conflict(
                    "destination identity changed; create a new export for the new archive instead of resuming",
                ));
            }
            (
                t.node_id.clone(),
                node.profile_revision,
                node.destination_identity,
                t.owner.clone(),
            )
        };
        if !self.sessions.is_archive_eligible(&owner, None) {
            return Err(ApiError::forbidden(
                "owner is not eligible in current gateway mode; cannot resume transfer",
            ));
        }
        self.write_audit(
            operator,
            "authorize-revision-resume",
            Some(&node_id),
            Some(transfer_id),
            "resumed",
            None,
        )?;
        let snapshot = {
            let mut st = self.state.lock().unwrap();
            if self
                .active_transfers
                .lock()
                .unwrap()
                .contains_key(transfer_id)
            {
                return Err(ApiError::conflict(
                    "delivery transfer worker is currently active; wait for it to pause before authorizing",
                ));
            }
            let export_id = st
                .transfers
                .get(transfer_id)
                .map(|t| t.resource_id.clone())
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            let (manifest_digest, exp_dest_id, seg_dest_id) = {
                let e = st
                    .exports
                    .get(&export_id)
                    .ok_or_else(|| ApiError::not_found("parent export missing"))?;
                let md = e
                    .manifest_digest
                    .clone()
                    .ok_or_else(|| ApiError::conflict("export is not sealed"))?;
                (
                    md,
                    e.destination_identity.clone(),
                    e.referenced_seg
                        .as_ref()
                        .map(|s| s.destination_identity.clone()),
                )
            };
            if exp_dest_id != current_dest_id
                || seg_dest_id
                    .as_deref()
                    .is_some_and(|d| !d.is_empty() && d != current_dest_id)
            {
                return Err(ApiError::conflict(
                    "destination identity changed; create a new export for the new archive instead of resuming",
                ));
            }
            let t = st
                .transfers
                .get_mut(transfer_id)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            if t.state != TransferState::Paused {
                return Err(ApiError::conflict("transfer is not paused"));
            }
            if t.objects
                .iter()
                .any(|o| o.status == SlotTransferStatus::Unknown)
            {
                return Err(ApiError::conflict(
                    "reconcile all unknown slot outcomes before resuming a paused delivery",
                ));
            }
            let previous = t.clone();
            for o in &mut t.objects {
                if o.status == SlotTransferStatus::Rejected {
                    o.status = SlotTransferStatus::Unsent;
                    o.dispatch_intent_persisted = false;
                    o.error = None;
                }
            }
            t.error = None;
            t.revision_authorizations.push(RevisionAuthorization {
                manifest_digest,
                profile_revision: new_rev.clone(),
                operator: operator.to_string(),
                authorized_at: iso(now_utc()),
                reviewed_destination: reviewed_destination.to_string(),
            });
            t.profile_revision = new_rev;
            t.state = TransferState::Reconciling;
            t.operator_authorized_resume = true;
            t.sequence += 1;
            let snap = transfer_snapshot(t);
            if let Err(err) = self.persist_state(&st) {
                st.transfers.insert(transfer_id.into(), previous);
                return Err(err);
            }
            snap
        };
        let _ = self.work_tx.send(WorkItem::Deliver {
            transfer_id: transfer_id.to_string(),
        });
        Ok(snapshot)
    }

    /// Operator console: record authoritative evidence against a slot and
    /// recompute the transfer's state. If the delivery is `paused`, it stays
    /// `paused` until an operator explicitly authorizes resumption.
    pub fn record_slot_evidence(
        &self,
        transfer_id: &str,
        slot: usize,
        outcome: SlotTransferStatus,
        operator: &str,
        note: &str,
    ) -> Result<Value, ApiError> {
        self.write_audit(
            operator,
            "record-slot-evidence",
            None,
            Some(transfer_id),
            "reconciled",
            None,
        )?;
        let snapshot = {
            let mut st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get_mut(transfer_id)
                .filter(|t| t.direction == TransferDirection::Delivery)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            let previous = t.clone();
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
            if t.state != TransferState::Paused {
                t.state = compute_delivery_outcome(&t.objects, t.cancellation_requested);
            }
            t.sequence += 1;
            let snap = transfer_snapshot(t);
            if let Err(err) = self.persist_state(&st) {
                st.transfers.insert(transfer_id.into(), previous);
                return Err(err);
            }
            snap
        };
        Ok(snapshot)
    }

    /// Operator console: record clinical viewer verification evidence for a delivery transfer.
    #[allow(clippy::too_many_arguments)]
    pub fn record_viewer_confirmation(
        &self,
        transfer_id: &str,
        operator: &str,
        viewer_product: &str,
        viewer_version: &str,
        patient_verified: bool,
        study_verified: bool,
        geometry_verified: bool,
        units_verified: bool,
        notes: &str,
    ) -> Result<Value, ApiError> {
        let op = operator.trim();
        let prod = viewer_product.trim();
        let ver = viewer_version.trim();
        if op.is_empty() || prod.is_empty() || ver.is_empty() {
            return Err(ApiError::invalid_spec(
                "operator, viewerProduct and viewerVersion are required",
            ));
        }
        self.reload_external_files();

        let (node_id, series_uid) = {
            let st = self.state.lock().unwrap();
            if st
                .expired_tombstones
                .contains_key(&format!("transfer:{transfer_id}"))
            {
                return Err(ApiError::expired("delivery transfer has expired"));
            }
            let t = st
                .transfers
                .get(transfer_id)
                .filter(|t| t.direction == TransferDirection::Delivery)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("delivery transfer has expired"));
            }
            if t.state != TransferState::Accepted {
                return Err(ApiError::conflict(
                    "viewer confirmation can only be recorded for an accepted delivery transfer",
                ));
            }
            let series_uid = st
                .exports
                .get(&t.resource_id)
                .map(|e| e.series_instance_uid.clone());
            (t.node_id.clone(), series_uid)
        };

        if let Some(node) = self.node_config_cached(&node_id) {
            if let Some(expected_viewer) = &node.viewer_product {
                if expected_viewer.name.trim() != prod || expected_viewer.version.trim() != ver {
                    return Err(ApiError::invalid_spec(format!(
                        "viewerProduct/viewerVersion must match configured node viewer '{} {}'",
                        expected_viewer.name, expected_viewer.version
                    )));
                }
            }
        }

        let complete = patient_verified && study_verified && geometry_verified && units_verified;
        let outcome = if complete { "confirmed" } else { "partial" };
        let evidence = json!({
            "confirmedAt": iso(now_utc()),
            "operator": op,
            "viewerProduct": prod,
            "viewerVersion": ver,
            "patientVerified": patient_verified,
            "studyVerified": study_verified,
            "geometryVerified": geometry_verified,
            "unitsVerified": units_verified,
            "complete": complete,
            "notes": notes.trim(),
        });

        // Write audit record (with product/version/flags, zero PHI) BEFORE persisting state!
        self.write_audit_with_details(
            op,
            "delivery-viewer-confirmed",
            Some(&node_id),
            Some(transfer_id),
            outcome,
            None,
            Some(json!({
                "viewerProduct": prod,
                "viewerVersion": ver,
                "patientVerified": patient_verified,
                "studyVerified": study_verified,
                "geometryVerified": geometry_verified,
                "unitsVerified": units_verified,
                "complete": complete,
            })),
        )?;

        let (snap_val, snap_rec) = {
            let mut st = self.state.lock().unwrap();
            let t = st
                .transfers
                .get_mut(transfer_id)
                .filter(|t| t.direction == TransferDirection::Delivery)
                .ok_or_else(|| ApiError::not_found("no such delivery transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("delivery transfer has expired"));
            }
            if t.state != TransferState::Accepted {
                return Err(ApiError::conflict(
                    "viewer confirmation can only be recorded for an accepted delivery transfer",
                ));
            }
            t.verification.viewer = Some(evidence.clone());
            t.sequence += 1;
            let rec = t.clone();
            let val = transfer_snapshot(t);
            self.persist_state(&st)?;
            (val, rec)
        };

        // Also update any matching protected delivery record so viewer evidence survives purge.
        {
            let mut prot = self.protected.lock().unwrap();
            let mut changed = false;
            for rec in prot.iter_mut() {
                let matched_tid = rec.transfer_id.as_deref() == Some(transfer_id);
                let matched_series = series_uid
                    .as_deref()
                    .is_some_and(|suid| rec.series_instance_uid == suid);
                if matched_tid || matched_series {
                    rec.viewer_confirmation = Some(evidence.clone());
                    changed = true;
                }
            }
            if changed {
                self.persist_protected(&prot)?;
            }
        }

        self.emit_transfer_state(&snap_rec, false);
        Ok(snap_val)
    }

    /// Operator console: resolve a protected delivery record after remediation.
    pub fn resolve_protected_delivery(
        &self,
        record_id: &str,
        operator: &str,
        remediation_status: &str,
    ) -> Result<Value, ApiError> {
        if remediation_status.trim().is_empty() {
            return Err(ApiError::invalid_spec("remediation_status is required"));
        }
        self.write_audit(
            operator,
            "resolve-protected-delivery",
            None,
            Some(record_id),
            remediation_status,
            None,
        )?;
        let mut prot = self.protected.lock().unwrap();
        let rec = prot
            .iter_mut()
            .find(|r| r.id == record_id)
            .ok_or_else(|| ApiError::not_found("no such protected delivery record"))?;
        rec.remediation_status = remediation_status.to_string();
        if matches!(remediation_status, "resolved" | "cleared" | "closed") {
            rec.prevent_until = Some(iso(now_utc()));
        }
        let val = serde_json::to_value(rec.clone()).unwrap_or(Value::Null);
        self.persist_protected(&prot)?;
        Ok(val)
    }

    /// Checks cached grants and node config ONLY (never touches `self.state`).
    fn require_grant_cached(
        &self,
        owner: &str,
        node_id: &str,
        op: PacsOperation,
        family: Option<&str>,
    ) -> Result<(OwnerGrant, PacsNodeConfig), ApiError> {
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
        adapter_copy_bytes: u64,
    ) -> Result<String, ApiError> {
        let hash = sha256_bytes(bytes);
        let limits = self.config.lock().unwrap().limits.clone();
        let add_bytes = (bytes.len() as u64).saturating_add(adapter_copy_bytes);
        let (owner_used, install_used) = self.staged_bytes(st, owner);
        if owner_used.saturating_add(add_bytes) > limits.owner_bytes {
            return Err(ApiError::too_large("owner PACS staging quota exceeded"));
        }
        if install_used.saturating_add(add_bytes) > limits.installation_bytes {
            return Err(ApiError::too_large(
                "installation PACS staging quota exceeded",
            ));
        }
        st.pending_unlinks.remove(&hash);
        let blob_path = self.blobs_dir.join(&hash);
        if !blob_path.exists() {
            self.write_blob_file(&hash, bytes)?;
        }
        *st.blob_refs.entry(hash.clone()).or_insert(0) += 1;
        Ok(hash)
    }

    fn write_blob_file(&self, hash: &str, bytes: &[u8]) -> Result<(), ApiError> {
        let blob_path = self.blobs_dir.join(hash);
        if blob_path.exists() {
            return Ok(());
        }
        let tmp = self
            .blobs_dir
            .join(format!("{hash}.{}.pending", new_job_id()));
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
        Ok(())
    }

    /// Computes total owner and installation staged bytes across live
    /// retrievals, exports, adapter local copies AND pending cleanups.
    fn staged_bytes(&self, st: &PersistedState, owner: &str) -> (u64, u64) {
        let mut owner_total = 0u64;
        let mut install_total = 0u64;
        for r in st.retrievals.values() {
            let b: u64 = r
                .inputs
                .iter()
                .flat_map(|i| i.objects.iter())
                .map(|o| {
                    if o.adapter_local_id.is_some() {
                        o.bytes.saturating_mul(2)
                    } else {
                        o.bytes
                    }
                })
                .sum();
            install_total = install_total.saturating_add(b);
            if r.owner == owner {
                owner_total = owner_total.saturating_add(b);
            }
        }
        for e in st.exports.values() {
            let b: u64 = e.slots.iter().map(|s| s.bytes).sum();
            install_total = install_total.saturating_add(b);
            if e.owner == owner {
                owner_total = owner_total.saturating_add(b);
            }
        }
        for p in &st.pending_cleanups {
            install_total = install_total.saturating_add(p.estimated_bytes);
            if p.owner == owner {
                owner_total = owner_total.saturating_add(p.estimated_bytes);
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
        self.reload_external_files();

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

        // Recheck grant & study scope BEFORE replay or outbound query!
        let (grant, node) =
            self.require_grant_cached(owner, node_id, PacsOperation::Search, None)?;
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

        // Serialize concurrent identical requests for (owner, "searches", key).
        let lock = self
            .idempotency_locks
            .for_key(owner, &format!("searches:{key}"));
        let _guard = lock.lock().await;

        let req_digest = sha256_json(body);
        if let Some(existing_id) = self.check_idempotency(owner, "searches", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(rec) = st.searches.get(&existing_id) {
                if !is_expired(&rec.expires_at) {
                    let mut filtered = rec.clone();
                    filtered.studies.retain(|s| {
                        let mods: Vec<String> =
                            s.series.iter().map(|sr| sr.modality.clone()).collect();
                        grant.study_scope.allows_identity(
                            &s.patient_id,
                            &s.study_instance_uid,
                            &mods,
                        )
                    });
                    return Ok(search_response(&filtered));
                }
            }
        }

        let limits = self.config.lock().unwrap().limits.clone();
        let adapter = self
            .adapter(node_id)
            .ok_or_else(|| ApiError::runner_unavailable("PACS adapter unavailable"))?;
        let raw_studies = adapter
            .find(&filters, limits.max_search_results)
            .await
            .map_err(|e| ApiError::runner_unavailable(format!("PACS search failed: {e}")))?;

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
        self.write_audit(owner, "search", Some(node_id), Some(&search_id), "ok", None)?;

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
            st.searches.insert(search_id, rec);
            self.persist_state(&st)?;
        }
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
        self.reload_external_files();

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

        let lock = self
            .idempotency_locks
            .for_key(owner, &format!("retrievals:{key}"));
        let _guard = lock.lock().await;

        let req_digest = sha256_json(body);
        if let Some(existing_id) = self.check_idempotency(owner, "retrievals", key, &req_digest)? {
            let existing = {
                let st = self.state.lock().unwrap();
                st.retrievals.get(&existing_id).cloned()
            };
            if let Some(ret) = existing {
                let (grant, _) =
                    self.require_grant_cached(owner, &ret.node_id, PacsOperation::Retrieve, None)?;
                if !grant.study_scope.allows_identity(
                    &ret.patient_id,
                    &ret.study_instance_uid,
                    &ret.modalities(),
                ) {
                    return Err(ApiError::forbidden(
                        "study is no longer permitted by current grant scope",
                    ));
                }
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

        let search = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("search:{search_id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("search handle has expired"));
                }
                return Err(ApiError::not_found("no such search"));
            }
            let s = st
                .searches
                .get(search_id)
                .filter(|s| s.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such search"))?;
            if is_expired(&s.expires_at) {
                return Err(ApiError::expired("search handle has expired"));
            }
            s.clone()
        };

        let (grant, node) =
            self.require_grant_cached(owner, &search.node_id, PacsOperation::Retrieve, None)?;
        if node.profile_revision != search.profile_revision {
            return Err(ApiError::profile_changed(
                "node profileRevision changed since search; run a new search",
            ));
        }

        let mut matched_study: Option<&SearchStudyEntry> = None;
        let mut resolved_series: Vec<(String, String, String)> = Vec::new();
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
            resolved_series.push((
                role.clone(),
                series.series_instance_uid.clone(),
                series.modality.clone(),
            ));
        }
        let study = matched_study.unwrap();

        // Revalidate current grant's study scope against the selected study!
        let selected_mods: Vec<String> =
            resolved_series.iter().map(|(_, _, m)| m.clone()).collect();
        if !grant.study_scope.allows_identity(
            &study.patient_id,
            &study.study_instance_uid,
            &selected_mods,
        ) {
            return Err(ApiError::forbidden(
                "selected study is outside the owner's current authorized study scope",
            ));
        }

        let adapter = self
            .adapter(&search.node_id)
            .ok_or_else(|| ApiError::runner_unavailable("PACS adapter unavailable"))?;
        let limits = self.config.lock().unwrap().limits.clone();
        let mut frozen_inputs = Vec::with_capacity(resolved_series.len());
        let mut total_instances = 0usize;
        for (role, series_uid, modality) in resolved_series {
            let expected = adapter
                .series_inventory(&study.study_instance_uid, &series_uid)
                .await
                .map_err(|e| {
                    ApiError::runner_unavailable(format!("failed to freeze series inventory: {e}"))
                })?;
            if expected.is_empty() {
                return Err(ApiError::invalid_spec("Selected series has no instances"));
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
                modality,
                expected_sop_instance_uids: expected,
                received_sop_instance_uids: Vec::new(),
                objects: Vec::new(),
            });
        }

        let created = now_utc();
        let expires = created + chrono::Duration::seconds(limits.retention_seconds as i64);
        let retrieval_id = new_job_id();
        let transfer_id = new_job_id();

        // Write audit BEFORE persisting and enqueuing!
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
            identity_established: false,
            status: RetrievalStatus::Queued,
            created_at: iso(created),
            expires_at: iso(expires),
            inputs: frozen_inputs,
            manifest_digest: None,
            error: None,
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
            operator_authorized_resume: false,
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
            if let Err(err) = self.persist_state(&st) {
                st.retrievals.remove(&retrieval_id);
                st.transfers.remove(&transfer_id);
                st.idempotency.remove(&format!("{owner}:retrievals:{key}"));
                return Err(err);
            }
        }
        let _ = self.work_tx.send(WorkItem::Retrieve { transfer_id });
        Ok(resp)
    }

    /// Multi-node-safe, race-free unsolicited C-STORE quarantine for a local
    /// adapter store (e.g. gateway Orthanc). Lists Orthanc FIRST, then takes
    /// the allow-list across ALL nodes sharing that store AFTER listing so
    /// newly started retrievals/deliveries are never deleted.
    async fn quarantine_unsolicited_for_node(&self, node_id: &str, resource_id: Option<&str>) {
        let Some(adapter) = self.adapter(node_id) else {
            return;
        };
        let Some(shared_key) = adapter.shared_local_store_key() else {
            return;
        };
        // Sweep again later if a download or verification is in flight.
        let Ok(_exclusive) = self.receiver_lock(&shared_key).try_write_owned() else {
            return;
        };
        let Ok(local_instances) = adapter.list_local_instances().await else {
            return;
        };
        if local_instances.is_empty() {
            return;
        }
        // Snapshot allowed SOP UIDs AFTER listing across ALL nodes sharing this Orthanc!
        let allowed = self.all_active_sop_uids_for_store(&shared_key);
        let to_delete: Vec<String> = local_instances
            .into_iter()
            .filter(|(_, sop_uid)| !allowed.contains(sop_uid))
            .map(|(local_id, _)| local_id)
            .collect();
        if !to_delete.is_empty() && adapter.delete_local(&to_delete).await.is_ok() {
            let _ = self.write_audit(
                "gateway",
                "quarantine-unsolicited",
                Some(node_id),
                resource_id,
                &format!("quarantined:{}", to_delete.len()),
                None,
            );
        }
    }

    fn all_active_sop_uids_for_store(&self, shared_key: &str) -> BTreeSet<String> {
        let matching_nodes = self.receiver_nodes(shared_key);
        let st = self.state.lock().unwrap();
        let mut allowed = BTreeSet::new();
        for r in st.retrievals.values() {
            if matching_nodes.contains(&r.node_id)
                && !matches!(
                    r.status,
                    RetrievalStatus::Cancelled | RetrievalStatus::Failed
                )
            {
                for inp in &r.inputs {
                    for u in &inp.expected_sop_instance_uids {
                        allowed.insert(u.clone());
                    }
                }
            }
        }
        for e in st.exports.values() {
            if matching_nodes.contains(&e.node_id) {
                for s in &e.slots {
                    allowed.insert(s.sop_instance_uid.clone());
                }
            }
        }
        allowed
    }

    async fn run_retrieval(&self, transfer_id: &str) {
        let Some(active_guard) = self.try_acquire_active(transfer_id) else {
            return;
        };
        self.reload_external_files();

        let (owner, node_id, retrieval_id, study_uid, expected_rev, pat_id, mods) = {
            let st = self.state.lock().unwrap();
            let Some(t) = st.transfers.get(transfer_id) else {
                return;
            };
            if t.cancellation_requested || t.state != TransferState::Queued {
                return;
            }
            let Some(r) = st.retrievals.get(&t.resource_id) else {
                return;
            };
            if is_expired(&r.expires_at) {
                return;
            }
            (
                t.owner.clone(),
                t.node_id.clone(),
                r.retrieval_id.clone(),
                r.study_instance_uid.clone(),
                t.profile_revision.clone(),
                r.patient_id.clone(),
                r.modalities(),
            )
        };

        let eligible = self.sessions.is_archive_eligible(&owner, None);
        let grant_ok = self
            .require_grant_cached(&owner, &node_id, PacsOperation::Retrieve, None)
            .ok()
            .filter(|(g, node)| {
                node.profile_revision == expected_rev
                    && g.study_scope.allows_identity(&pat_id, &study_uid, &mods)
            });
        if grant_ok.filter(|_| eligible).is_none() {
            self.pause_transfer(transfer_id, Some(&active_guard));
            return;
        }
        if self.adapter(&node_id).is_none() {
            self.fail_retrieval_and_cleanup(
                transfer_id,
                &retrieval_id,
                &owner,
                &node_id,
                vec![],
                0,
                "adapter-unavailable",
                "PACS adapter unavailable",
                &active_guard,
            );
            return;
        }
        let spool_limit = self.config.lock().unwrap().limits.receiver_spool_bytes;

        // Quarantine unsolicited C-STOREs BEFORE checking spool so they cannot permanently jam retrieval!
        self.quarantine_unsolicited_for_node(&node_id, Some(&retrieval_id))
            .await;

        if !self.update_retrieval_state(
            transfer_id,
            &active_guard,
            &retrieval_id,
            RetrievalStatus::Receiving,
            TransferState::Receiving,
        ) {
            if self.is_transfer_cancelled_not_paused(transfer_id) {
                self.cancel_retrieval_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &owner,
                    &node_id,
                    vec![],
                    0,
                    &active_guard,
                )
                .await;
            }
            return;
        }

        let (plan, mut established_identity) = {
            let st = self.state.lock().unwrap();
            let Some(r) = st.retrievals.get(&retrieval_id) else {
                return;
            };
            let existing_id = if r.identity_established {
                Some((
                    r.patient_id.clone(),
                    r.issuer_of_patient_id.clone(),
                    r.original_attributes.clone(),
                ))
            } else {
                None
            };
            let plan: Vec<(usize, String, Vec<String>)> = r
                .inputs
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
                .collect();
            (plan, existing_id)
        };

        for (input_idx, series_uid, missing_uids) in plan {
            if missing_uids.is_empty() {
                continue;
            }
            // Recheck live grant, scope, and pause/cancel between series!
            self.reload_external_files();
            if self.is_transfer_cancelled_or_paused(transfer_id) {
                if self.is_transfer_cancelled_not_paused(transfer_id) {
                    self.cancel_retrieval_cleanup(
                        transfer_id,
                        &retrieval_id,
                        &owner,
                        &node_id,
                        vec![],
                        0,
                        &active_guard,
                    )
                    .await;
                }
                return;
            }
            let current_grant = match self
                .require_grant_cached(&owner, &node_id, PacsOperation::Retrieve, None)
                .ok()
                .filter(|(g, n)| {
                    self.sessions.is_archive_eligible(&owner, None)
                        && n.profile_revision == expected_rev
                        && g.study_scope.allows_identity(&pat_id, &study_uid, &mods)
                }) {
                Some((g, _)) => g,
                None => {
                    self.pause_transfer(transfer_id, Some(&active_guard));
                    return;
                }
            };
            let Some(adapter) = self.adapter(&node_id) else {
                self.fail_retrieval_and_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &owner,
                    &node_id,
                    vec![],
                    0,
                    "adapter-unavailable",
                    "PACS adapter unavailable",
                    &active_guard,
                );
                return;
            };

            // A concurrent DELETE must not unlink a shared Orthanc instance
            // between /tools/find and /file. Hold through the batch commit so
            // cleanup sees the new reference before it can delete anything.
            let _read = if let Some(key) = adapter.shared_local_store_key() {
                Some(self.receiver_lock(&key).read_owned().await)
            } else {
                None
            };
            let allowed = || {
                self.reload_external_files();
                !self.is_transfer_cancelled_or_paused(transfer_id)
                    && self.sessions.is_archive_eligible(&owner, None)
                    && self
                        .require_grant_cached(&owner, &node_id, PacsOperation::Retrieve, None)
                        .is_ok_and(|(grant, node)| {
                            node.profile_revision == expected_rev
                                && grant
                                    .study_scope
                                    .allows_identity(&pat_id, &study_uid, &mods)
                        })
            };
            let retrieved = match adapter
                .retrieve_instances(
                    &study_uid,
                    &series_uid,
                    &missing_uids,
                    spool_limit,
                    &allowed,
                )
                .await
            {
                Ok(items) => items,
                Err(failure) if failure.code == "dispatch-stopped" => {
                    if self.is_transfer_cancelled_not_paused(transfer_id) {
                        self.cancel_retrieval_cleanup(
                            transfer_id,
                            &retrieval_id,
                            &owner,
                            &node_id,
                            vec![],
                            0,
                            &active_guard,
                        )
                        .await;
                    } else {
                        self.pause_transfer(transfer_id, Some(&active_guard));
                    }
                    return;
                }
                Err(failure) => {
                    self.fail_retrieval_and_cleanup(
                        transfer_id,
                        &retrieval_id,
                        &owner,
                        &node_id,
                        failure.partial_local_ids,
                        0,
                        failure.code,
                        &failure.message,
                        &active_guard,
                    );
                    return;
                }
            };

            // Collect ALL adapter local IDs & adapter-copy bytes from this batch up front!
            let batch_local_ids: Vec<String> = retrieved
                .iter()
                .filter_map(|item| item.adapter_local_id.clone())
                .collect();
            let batch_adapter_bytes: u64 = retrieved
                .iter()
                .filter(|item| item.adapter_local_id.is_some())
                .map(|item| item.bytes.len() as u64)
                .sum();

            if self.is_transfer_cancelled_or_paused(transfer_id) {
                if self.is_transfer_cancelled_not_paused(transfer_id) {
                    self.cancel_retrieval_cleanup(
                        transfer_id,
                        &retrieval_id,
                        &owner,
                        &node_id,
                        batch_local_ids,
                        batch_adapter_bytes,
                        &active_guard,
                    )
                    .await;
                } else {
                    self.queue_orphan_local_cleanup(
                        &owner,
                        &node_id,
                        batch_local_ids,
                        batch_adapter_bytes,
                    );
                }
                return;
            }

            // Parse DICOM objects and validate identity/scope OUTSIDE `self.state.lock()`
            // with ZERO unlocked disk writes (eliminating blob-cleanup races and quota leaks!).
            let mut prepared: Vec<(super::dicom::ParsedDicom, Vec<u8>, Option<String>)> =
                Vec::with_capacity(retrieved.len());
            let mut batch_error: Option<(&'static str, String)> = None;
            let mut batch_identity = established_identity.clone();
            for item in retrieved {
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
                        "retrieved object SOPInstanceUID does not match frozen inventory".into(),
                    ));
                    break;
                }
                if parsed.study_instance_uid != study_uid
                    || parsed.series_instance_uid != series_uid
                {
                    batch_error = Some((
                        "mixed-identity",
                        "retrieved object study/series UID does not match selected study".into(),
                    ));
                    break;
                }
                let obj_identity = (
                    parsed.patient_id.clone(),
                    parsed.issuer_of_patient_id.clone(),
                    parsed.original_attributes.clone(),
                );
                if !current_grant.study_scope.allows_identity(
                    &parsed.patient_id,
                    &parsed.study_instance_uid,
                    std::slice::from_ref(&parsed.modality),
                ) {
                    batch_error = Some((
                        "forbidden",
                        "retrieved instance identity falls outside authorized study scope".into(),
                    ));
                    break;
                }
                match &batch_identity {
                    None => batch_identity = Some(obj_identity),
                    Some(prev) if prev != &obj_identity => {
                        batch_error = Some((
                            "mixed-identity",
                            "retrieved series mixes patient/identity attributes across instances"
                                .into(),
                        ));
                        break;
                    }
                    Some(_) => {}
                }
                prepared.push((parsed, item.bytes, item.adapter_local_id));
            }

            if let Some((code, msg)) = batch_error {
                self.fail_retrieval_and_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &owner,
                    &node_id,
                    batch_local_ids,
                    batch_adapter_bytes,
                    code,
                    &msg,
                    &active_guard,
                );
                return;
            }

            enum CommitOutcome {
                Committed(Option<Box<TransferRecord>>),
                Terminal { queued_cleanup: bool },
            }

            let commit_outcome = {
                let mut st = self.state.lock().unwrap();
                let transfer_state = st
                    .transfers
                    .get(transfer_id)
                    .map(|t| (t.cancellation_requested, t.state));
                if !st.retrievals.contains_key(&retrieval_id)
                    || transfer_state.is_none()
                    || matches!(transfer_state, Some((_, TransferState::Paused)))
                {
                    let queued_cleanup = if !batch_local_ids.is_empty() {
                        st.pending_cleanups.push(PendingCleanup {
                            id: new_job_id(),
                            owner: owner.clone(),
                            node_id: Some(node_id.clone()),
                            adapter_local_ids: batch_local_ids,
                            blob_hashes: Vec::new(),
                            estimated_bytes: batch_adapter_bytes,
                            tombstone_keys: Vec::new(),
                            created_at: iso(now_utc()),
                        });
                        let _ = self.persist_state(&st);
                        true
                    } else {
                        false
                    };
                    CommitOutcome::Terminal { queued_cleanup }
                } else if matches!(transfer_state, Some((true, _))) {
                    let queued_cleanup = Self::clear_retrieval_and_queue_cleanup(
                        &mut st,
                        &retrieval_id,
                        &owner,
                        &node_id,
                        batch_local_ids,
                        batch_adapter_bytes,
                    );
                    if let Some(ret) = st.retrievals.get_mut(&retrieval_id) {
                        ret.status = RetrievalStatus::Cancelled;
                    }
                    let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                        for o in &mut t.objects {
                            o.status = SlotTransferStatus::Unsent;
                        }
                        if t.state != TransferState::Paused {
                            t.state = TransferState::Cancelled;
                        }
                        t.sequence += 1;
                        Some(t.clone())
                    } else {
                        None
                    };
                    self.settle_transfer_locked(&mut st, snap.as_ref(), Some(&active_guard));
                    CommitOutcome::Terminal { queued_cleanup }
                } else {
                    let mut commit_error: Option<(&'static str, String)> = None;
                    for (parsed, bytes, adapter_local_id) in prepared {
                        let existing_match = st.retrievals.get(&retrieval_id).and_then(|ret| {
                            ret.inputs[input_idx]
                                .objects
                                .iter()
                                .find(|o| o.sop_instance_uid == parsed.sop_instance_uid)
                                .map(|o| o.sha256.clone())
                        });
                        if let Some(prev_hash) = existing_match {
                            if prev_hash != sha256_bytes(&bytes) {
                                commit_error = Some((
                                    "conflict",
                                    "conflicting bytes received for already-recorded SOPInstanceUID"
                                        .into(),
                                ));
                                break;
                            }
                            continue;
                        }
                        let byte_len = bytes.len() as u64;
                        let adapter_weight = if adapter_local_id.is_some() {
                            byte_len
                        } else {
                            0
                        };
                        let hash = match self.store_blob(&mut st, &owner, &bytes, adapter_weight) {
                            Ok(h) => h,
                            Err(api_err) => {
                                let code = if api_err.code == "too-large" {
                                    "quota-exceeded"
                                } else {
                                    "storage-error"
                                };
                                commit_error = Some((code, api_err.message));
                                break;
                            }
                        };
                        if let Some(ret) = st.retrievals.get_mut(&retrieval_id) {
                            if ret.inputs[input_idx].modality.is_empty() {
                                ret.inputs[input_idx].modality = parsed.modality.clone();
                            }
                            ret.inputs[input_idx]
                                .received_sop_instance_uids
                                .push(parsed.sop_instance_uid.clone());
                            let frames = parsed.frames();
                            ret.inputs[input_idx].objects.push(RetrievedObjectRecord {
                                object_id: new_job_id(),
                                bytes: byte_len,
                                sha256: hash,
                                series_instance_uid: parsed.series_instance_uid,
                                sop_class_uid: parsed.sop_class_uid,
                                sop_instance_uid: parsed.sop_instance_uid.clone(),
                                frame_of_reference_uid: parsed.frame_of_reference_uid,
                                transfer_syntax_uid: parsed.transfer_syntax_uid,
                                frames,
                                slice_thickness: parsed.slice_thickness,
                                spacing_between_slices: parsed.spacing_between_slices,
                                adapter_local_id,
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
                    if let Some((code, msg)) = commit_error {
                        let queued_cleanup = Self::clear_retrieval_and_queue_cleanup(
                            &mut st,
                            &retrieval_id,
                            &owner,
                            &node_id,
                            batch_local_ids,
                            batch_adapter_bytes,
                        );
                        let err = ErrorDetail {
                            code: code.to_string(),
                            message: msg,
                        };
                        if let Some(r) = st.retrievals.get_mut(&retrieval_id) {
                            r.status = RetrievalStatus::Failed;
                            r.error = Some(err.clone());
                        }
                        let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                            for o in &mut t.objects {
                                o.status = SlotTransferStatus::Unsent;
                            }
                            t.state = TransferState::Failed;
                            t.error = Some(err);
                            t.sequence += 1;
                            Some(t.clone())
                        } else {
                            None
                        };
                        self.settle_transfer_locked(&mut st, snap.as_ref(), Some(&active_guard));
                        CommitOutcome::Terminal { queued_cleanup }
                    } else {
                        if let Some((ref pid, ref issuer, ref orig)) = batch_identity {
                            if let Some(ret) = st.retrievals.get_mut(&retrieval_id) {
                                ret.patient_id = pid.clone();
                                ret.issuer_of_patient_id = issuer.clone();
                                ret.original_attributes = orig.clone();
                                ret.identity_established = true;
                            }
                        }
                        let snap = st.transfers.get(transfer_id).cloned().map(Box::new);
                        if self.persist_state(&st).is_err() {
                            self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                            return;
                        }
                        CommitOutcome::Committed(snap)
                    }
                }
            };
            match commit_outcome {
                CommitOutcome::Terminal { queued_cleanup } => {
                    if queued_cleanup {
                        let _ = self.work_tx.send(WorkItem::Cleanup);
                    }
                    return;
                }
                CommitOutcome::Committed(snap) => {
                    established_identity = batch_identity;
                    if let Some(t) = snap {
                        self.emit_transfer_state(&t, false);
                    }
                }
            }
        }

        // Quarantine any unsolicited C-STOREs after retrieval too.
        self.quarantine_unsolicited_for_node(&node_id, Some(&retrieval_id))
            .await;

        if !self.update_retrieval_state(
            transfer_id,
            &active_guard,
            &retrieval_id,
            RetrievalStatus::Validating,
            TransferState::Validating,
        ) {
            if self.is_transfer_cancelled_not_paused(transfer_id) {
                self.cancel_retrieval_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &owner,
                    &node_id,
                    vec![],
                    0,
                    &active_guard,
                )
                .await;
            }
            return;
        }

        enum FinalOutcome {
            Ready,
            Incomplete,
            Cancelled,
            Stop,
        }

        let final_outcome = {
            let mut st = self.state.lock().unwrap();
            let Some(t_state) = st
                .transfers
                .get(transfer_id)
                .map(|t| (t.cancellation_requested, t.state))
            else {
                return;
            };
            if t_state.1 == TransferState::Paused {
                FinalOutcome::Stop
            } else if t_state.0 {
                FinalOutcome::Cancelled
            } else if let Some(ret) = st.retrievals.get_mut(&retrieval_id) {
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
                    FinalOutcome::Incomplete
                } else {
                    if let Some((pid, issuer, orig)) = established_identity {
                        ret.patient_id = pid;
                        ret.issuer_of_patient_id = issuer;
                        ret.original_attributes = orig;
                        ret.identity_established = true;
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
                    if !self.settle_transfer_locked(&mut st, snap.as_ref(), Some(&active_guard)) {
                        return;
                    }
                    match snap {
                        Some(_) => FinalOutcome::Ready,
                        None => FinalOutcome::Stop,
                    }
                }
            } else {
                FinalOutcome::Stop
            }
        };
        match final_outcome {
            FinalOutcome::Stop => return,
            FinalOutcome::Cancelled => {
                self.cancel_retrieval_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &owner,
                    &node_id,
                    vec![],
                    0,
                    &active_guard,
                )
                .await;
                return;
            }
            FinalOutcome::Incomplete => {
                self.fail_retrieval_and_cleanup(
                    transfer_id,
                    &retrieval_id,
                    &owner,
                    &node_id,
                    vec![],
                    0,
                    "incomplete-inventory",
                    "received SOP inventory does not match frozen expected inventory",
                    &active_guard,
                );
                return;
            }
            FinalOutcome::Ready => {}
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

    fn queue_orphan_local_cleanup(
        &self,
        owner: &str,
        node_id: &str,
        local_ids: Vec<String>,
        estimated_bytes: u64,
    ) {
        if local_ids.is_empty() {
            return;
        }
        {
            let mut st = self.state.lock().unwrap();
            st.pending_cleanups.push(PendingCleanup {
                id: new_job_id(),
                owner: owner.to_string(),
                node_id: Some(node_id.to_string()),
                adapter_local_ids: local_ids,
                blob_hashes: Vec::new(),
                estimated_bytes,
                tombstone_keys: Vec::new(),
                created_at: iso(now_utc()),
            });
            let _ = self.persist_state(&st);
        }
        let _ = self.work_tx.send(WorkItem::Cleanup);
    }

    fn is_transfer_cancelled_not_paused(&self, transfer_id: &str) -> bool {
        let st = self.state.lock().unwrap();
        st.transfers
            .get(transfer_id)
            .is_some_and(|t| t.cancellation_requested && t.state != TransferState::Paused)
    }

    /// Atomically clears all stored objects from a failed/cancelled retrieval
    /// record and queues their blobs + adapter local copies (plus any extra
    /// batch local IDs & bytes) for cleanup with exact owner and byte accounting.
    fn clear_retrieval_and_queue_cleanup(
        st: &mut PersistedState,
        retrieval_id: &str,
        owner: &str,
        node_id: &str,
        extra_local_ids: Vec<String>,
        extra_bytes: u64,
    ) -> bool {
        let mut local_ids: BTreeSet<String> = extra_local_ids.into_iter().collect();
        let mut blob_hashes = Vec::new();
        let mut estimated_bytes = extra_bytes;
        if let Some(ret) = st.retrievals.get_mut(retrieval_id) {
            ret.identity_established = false;
            for inp in &mut ret.inputs {
                for o in &inp.objects {
                    if let Some(lid) = &o.adapter_local_id {
                        if local_ids.insert(lid.clone()) {
                            estimated_bytes =
                                estimated_bytes.saturating_add(o.bytes.saturating_mul(2));
                        } else {
                            estimated_bytes = estimated_bytes.saturating_add(o.bytes);
                        }
                    } else {
                        estimated_bytes = estimated_bytes.saturating_add(o.bytes);
                    }
                    blob_hashes.push(o.sha256.clone());
                }
                inp.received_sop_instance_uids.clear();
                inp.objects.clear();
            }
        }
        let local_vec: Vec<String> = local_ids.into_iter().collect();
        if local_vec.is_empty() && blob_hashes.is_empty() {
            return false;
        }
        st.pending_cleanups.push(PendingCleanup {
            id: new_job_id(),
            owner: owner.to_string(),
            node_id: Some(node_id.to_string()),
            adapter_local_ids: local_vec,
            blob_hashes,
            estimated_bytes,
            tombstone_keys: Vec::new(),
            created_at: iso(now_utc()),
        });
        true
    }

    #[allow(clippy::too_many_arguments)]
    async fn cancel_retrieval_cleanup(
        &self,
        transfer_id: &str,
        retrieval_id: &str,
        owner: &str,
        node_id: &str,
        extra_local_ids: Vec<String>,
        extra_bytes: u64,
        guard: &ActiveTransferGuard,
    ) {
        let queued = {
            let mut st = self.state.lock().unwrap();
            let queued = Self::clear_retrieval_and_queue_cleanup(
                &mut st,
                retrieval_id,
                owner,
                node_id,
                extra_local_ids,
                extra_bytes,
            );
            if let Some(ret) = st.retrievals.get_mut(retrieval_id) {
                ret.status = RetrievalStatus::Cancelled;
            }
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                for o in &mut t.objects {
                    o.status = SlotTransferStatus::Unsent;
                }
                if t.state != TransferState::Paused {
                    t.state = TransferState::Cancelled;
                }
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            self.settle_transfer_locked(&mut st, snap.as_ref(), Some(guard));
            queued
        };
        if queued {
            let _ = self.work_tx.send(WorkItem::Cleanup);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn fail_retrieval_and_cleanup(
        &self,
        transfer_id: &str,
        retrieval_id: &str,
        owner: &str,
        node_id: &str,
        extra_local_ids: Vec<String>,
        extra_bytes: u64,
        code: &str,
        message: &str,
        guard: &ActiveTransferGuard,
    ) {
        let queued = {
            let mut st = self.state.lock().unwrap();
            let queued = Self::clear_retrieval_and_queue_cleanup(
                &mut st,
                retrieval_id,
                owner,
                node_id,
                extra_local_ids,
                extra_bytes,
            );
            let err = ErrorDetail {
                code: code.to_string(),
                message: message.to_string(),
            };
            if let Some(r) = st.retrievals.get_mut(retrieval_id) {
                r.status = RetrievalStatus::Failed;
                r.error = Some(err.clone());
            }
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                for o in &mut t.objects {
                    o.status = SlotTransferStatus::Unsent;
                }
                t.state = TransferState::Failed;
                t.error = Some(err);
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            self.settle_transfer_locked(&mut st, snap.as_ref(), Some(guard));
            queued
        };
        if queued {
            let _ = self.work_tx.send(WorkItem::Cleanup);
        }
    }

    fn update_retrieval_state(
        &self,
        transfer_id: &str,
        guard: &ActiveTransferGuard,
        retrieval_id: &str,
        r_status: RetrievalStatus,
        t_state: TransferState,
    ) -> bool {
        let snap = {
            let mut st = self.state.lock().unwrap();
            let Some(t) = st.transfers.get_mut(transfer_id) else {
                return false;
            };
            if t.cancellation_requested || t.state == TransferState::Paused {
                return false;
            }
            t.state = t_state;
            t.sequence += 1;
            let snap = t.clone();
            if let Some(r) = st.retrievals.get_mut(retrieval_id) {
                r.status = r_status;
            }
            if self.persist_state(&st).is_err() {
                self.storage_failure_locked(&mut st, transfer_id, Some(guard));
                return false;
            }
            snap
        };
        self.emit_transfer_state(&snap, false);
        true
    }

    fn pause_transfer(&self, transfer_id: &str, guard: Option<&ActiveTransferGuard>) {
        let mut st = self.state.lock().unwrap();
        let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
            t.state = TransferState::Paused;
            t.sequence += 1;
            Some(t.clone())
        } else {
            None
        };
        self.settle_transfer_locked(&mut st, snap.as_ref(), guard);
    }

    fn is_transfer_cancelled_or_paused(&self, transfer_id: &str) -> bool {
        let st = self.state.lock().unwrap();
        st.transfers
            .get(transfer_id)
            .is_none_or(|t| t.cancellation_requested || t.state == TransferState::Paused)
    }

    /// `GET /api/v1/dicom/retrievals/{id}`
    pub fn get_retrieval(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.reload_external_files();
        let ret = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("retrieval:{id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("retrieval has expired"));
                }
                return Err(ApiError::not_found("no such retrieval"));
            }
            let r = st
                .retrievals
                .get(id)
                .filter(|r| r.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such retrieval"))?;
            if is_expired(&r.expires_at) {
                return Err(ApiError::expired("retrieval has expired"));
            }
            r.clone()
        };
        // Recheck live grant and study scope!
        let (grant, _) =
            self.require_grant_cached(owner, &ret.node_id, PacsOperation::Retrieve, None)?;
        if !grant.study_scope.allows_identity(
            &ret.patient_id,
            &ret.study_instance_uid,
            &ret.modalities(),
        ) {
            return Err(ApiError::forbidden(
                "study access is no longer permitted by current grant",
            ));
        }
        let manifest = if ret.status == RetrievalStatus::Ready {
            Some(retrieval_manifest_value(
                &ret,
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
        self.reload_external_files();
        let (ret, obj) = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st
                .expired_tombstones
                .get(&format!("retrieval:{retrieval_id}"))
            {
                if tomb.owner == owner {
                    return Err(ApiError::expired("retrieval has expired"));
                }
                return Err(ApiError::not_found("no such retrieval"));
            }
            let r = st
                .retrievals
                .get(retrieval_id)
                .filter(|r| r.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such retrieval"))?;
            if is_expired(&r.expires_at) {
                return Err(ApiError::expired("retrieval has expired"));
            }
            if r.status != RetrievalStatus::Ready {
                return Err(ApiError::conflict("retrieval is not ready"));
            }
            let obj = r
                .inputs
                .iter()
                .flat_map(|i| i.objects.iter())
                .find(|o| o.object_id == object_id)
                .cloned()
                .ok_or_else(|| ApiError::not_found("no such instance"))?;
            (r.clone(), obj)
        };
        let (grant, _) =
            self.require_grant_cached(owner, &ret.node_id, PacsOperation::Retrieve, None)?;
        if !grant.study_scope.allows_identity(
            &ret.patient_id,
            &ret.study_instance_uid,
            &ret.modalities(),
        ) {
            return Err(ApiError::forbidden(
                "study access is no longer permitted by current grant",
            ));
        }
        let path = self.blobs_dir.join(&obj.sha256);
        if !path.exists() {
            return Err(ApiError::not_found("staged instance bytes not found"));
        }
        Ok((path, obj.bytes, obj.sha256))
    }

    /// `POST /api/v1/dicom/exports`
    pub async fn create_export(
        &self,
        owner: &str,
        token: &str,
        key: &str,
        body: &Value,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.reload_external_files();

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

        let lock = self
            .idempotency_locks
            .for_key(owner, &format!("exports:{key}"));
        let _guard = lock.lock().await;

        let (grant, node) =
            self.require_grant_cached(owner, node_id, PacsOperation::Store, Some(family))?;

        let req_digest = sha256_json(body);
        if let Some(existing_id) = self.check_idempotency(owner, "exports", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(exp) = st.exports.get(&existing_id) {
                if !is_expired(&exp.expires_at) {
                    return Ok(export_reservation_response(exp));
                }
            }
        }

        if node.profile_revision != profile_revision {
            return Err(ApiError::profile_changed(
                "node profileRevision changed; refresh discovery before creating export",
            ));
        }

        // Fetch and validate parent retrieval + destination study scope + mapping contract.
        let ret = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st
                .expired_tombstones
                .get(&format!("retrieval:{retrieval_id}"))
            {
                if tomb.owner == owner {
                    return Err(ApiError::expired("retrieval has expired"));
                }
                return Err(ApiError::not_found("no such retrieval"));
            }
            let r = st
                .retrievals
                .get(retrieval_id)
                .filter(|r| r.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such retrieval"))?;
            if is_expired(&r.expires_at) {
                return Err(ApiError::expired("retrieval has expired"));
            }
            if r.status != RetrievalStatus::Ready {
                return Err(ApiError::conflict("retrieval is not ready"));
            }
            r.clone()
        };

        // Check destination node's grant studyScope against the parent retrieval!
        if !grant.study_scope.allows_identity(
            &ret.patient_id,
            &ret.study_instance_uid,
            &ret.modalities(),
        ) {
            return Err(ApiError::forbidden(
                "destination node grant does not authorize this study",
            ));
        }

        // Validate mapping and objectCount per output family.
        let mut referenced_seg: Option<ReferencedSegRecord> = None;
        match family {
            "derivedMR" | "seg" | "sr" => {
                let spatial_role = mapping
                    .get("spatialReferenceRole")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        ApiError::invalid_spec(format!(
                            "mapping.spatialReferenceRole is required for {family}"
                        ))
                    })?;
                if !ret.inputs.iter().any(|i| i.role == spatial_role) {
                    return Err(ApiError::invalid_spec(format!(
                        "mapping.spatialReferenceRole '{spatial_role}' is not in the parent retrieval"
                    )));
                }
                if let Some(roles) = mapping.get("contributingRoles").and_then(Value::as_array) {
                    for r in roles {
                        let Some(name) = r.as_str() else {
                            return Err(ApiError::invalid_spec(
                                "mapping.contributingRoles entries must be strings",
                            ));
                        };
                        if !ret.inputs.iter().any(|i| i.role == name) {
                            return Err(ApiError::invalid_spec(format!(
                                "mapping.contributingRoles references unknown role '{name}'"
                            )));
                        }
                    }
                }
                if (family == "seg" || family == "sr") && object_count != 1 {
                    return Err(ApiError::invalid_spec(format!(
                        "{family} export requires objectCount == 1"
                    )));
                }
                if family == "sr" {
                    if let Some(ref_val) = mapping.get("referencedExportId") {
                        let Some(ref_export_id) = ref_val.as_str().filter(|s| !s.trim().is_empty())
                        else {
                            return Err(ApiError::invalid_spec(
                                "mapping.referencedExportId must be a non-empty string",
                            ));
                        };
                        let st = self.state.lock().unwrap();
                        let seg_exp = st
                            .exports
                            .get(ref_export_id)
                            .filter(|e| e.owner == owner)
                            .ok_or_else(|| {
                                ApiError::invalid_spec(
                                    "mapping.referencedExportId does not refer to a known export owned by this pairing",
                                )
                            })?;
                        if is_expired(&seg_exp.expires_at) {
                            return Err(ApiError::expired("referenced SEG export has expired"));
                        }
                        if seg_exp.family != "seg"
                            || seg_exp.retrieval_id != ret.retrieval_id
                            || seg_exp.node_id != node.id
                            || seg_exp.destination_identity != node.destination_identity
                        {
                            return Err(ApiError::invalid_spec(
                                "mapping.referencedExportId must reference a 'seg' export for the same retrieval, node, and destination identity",
                            ));
                        }
                        if seg_exp.status != ExportStatus::Sealed
                            || seg_exp.manifest_digest.is_none()
                        {
                            return Err(ApiError::conflict(
                                "mapping.referencedExportId must reference a sealed 'seg' export",
                            ));
                        }
                        let Some(seg_slot) = seg_exp.slots.first() else {
                            return Err(ApiError::invalid_spec(
                                "referenced SEG export has no reserved slot",
                            ));
                        };
                        if seg_slot.sha256.is_none() {
                            return Err(ApiError::conflict(
                                "referenced SEG export has no uploaded object",
                            ));
                        }
                        referenced_seg = Some(ReferencedSegRecord {
                            export_id: seg_exp.export_id.clone(),
                            series_instance_uid: seg_exp.series_instance_uid.clone(),
                            sop_instance_uid: seg_slot.sop_instance_uid.clone(),
                            destination_identity: seg_exp.destination_identity.clone(),
                            manifest_digest: seg_exp.manifest_digest.clone().unwrap_or_default(),
                            segment_numbers: seg_slot.segment_numbers.clone(),
                        });
                    }
                }
            }
            _ => {
                return Err(ApiError::invalid_spec(format!(
                    "unsupported export family '{family}'"
                )));
            }
        }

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

        let export_id = new_job_id();
        self.write_audit(
            owner,
            "export-reserve",
            Some(&node.id),
            Some(&export_id),
            "staging",
            None,
        )?;

        let mut st = self.state.lock().unwrap();
        // Check protected delivery records UNDER `self.state` lock (consistent lock order:
        // state -> protected) so a concurrent purge cannot slip between checks!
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
        // Check BOTH live AND expired-awaiting-sweep exports to close the expiry-to-sweep gap!
        if let Some(existing) = st
            .exports
            .values()
            .find(|e| e.natural_key_digest == natural_key_digest)
            .cloned()
        {
            if is_expired(&existing.expires_at) {
                if existing.transfer_id.is_some() {
                    return Err(ApiError::conflict(
                        "a previously dispatched export exists for this result and awaits protected archival",
                    ));
                }
            } else {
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
        }

        let mut forbidden_uids: BTreeSet<String> = BTreeSet::new();
        forbidden_uids.insert(ret.study_instance_uid.clone());
        for inp in &ret.inputs {
            forbidden_uids.insert(inp.series_instance_uid.clone());
            for u in &inp.expected_sop_instance_uids {
                forbidden_uids.insert(u.clone());
            }
        }
        if let Some(ref seg_ref) = referenced_seg {
            forbidden_uids.insert(seg_ref.series_instance_uid.clone());
            forbidden_uids.insert(seg_ref.sop_instance_uid.clone());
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
                segment_numbers: Vec::new(),
            })
            .collect();

        let created = now_utc();
        let default_exp = created + chrono::Duration::seconds(limits.retention_seconds as i64);
        let parent_exp = parse_iso(&ret.expires_at).unwrap_or(default_exp);
        let expires = default_exp.min(parent_exp);

        let exp = ExportRecord {
            export_id: export_id.clone(),
            retrieval_id: ret.retrieval_id.clone(),
            owner: owner.to_string(),
            principal: grant.principal,
            node_id: node.id,
            profile_revision: node.profile_revision,
            destination_identity: node.destination_identity,
            family: family.to_string(),
            method: method.clone(),
            result_digest: result_digest.to_string(),
            mapping: mapping.clone(),
            referenced_seg,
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
        st.exports.insert(export_id, exp);
        self.persist_state(&st)?;
        Ok(resp)
    }

    fn validate_export_object(
        parsed: &ParsedDicom,
        exp: &ExportRecord,
        slot: &ExportSlotRecord,
        ret: &RetrievalRecord,
        node: &PacsNodeConfig,
    ) -> Result<(Vec<String>, Vec<u16>), ApiError> {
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

        let spatial_role = exp
            .mapping
            .get("spatialReferenceRole")
            .and_then(Value::as_str)
            .unwrap_or("");
        let spatial_input = ret
            .inputs
            .iter()
            .find(|i| i.role == spatial_role)
            .ok_or_else(|| {
                ApiError::invalid_spec("spatialReferenceRole missing from parent retrieval")
            })?;
        let all_source_objs: BTreeMap<&str, &RetrievedObjectRecord> = ret
            .inputs
            .iter()
            .flat_map(|i| i.objects.iter())
            .map(|o| (o.sop_instance_uid.as_str(), o))
            .collect();

        match exp.family.as_str() {
            "derivedMR" => {
                if parsed.sop_class_uid != SOP_MR_IMAGE_STORAGE {
                    return Err(ApiError::invalid_spec(
                        "derivedMR export requires MR Image Storage SOPClassUID",
                    ));
                }
                if !parsed.has_pixel_data {
                    return Err(ApiError::invalid_spec(
                        "exported DICOM object must contain pixel data",
                    ));
                }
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
                if let Some((parent, child)) = parsed
                    .nested_tags
                    .iter()
                    .find(|(p, c)| !is_allowed_derived_mr_nested_tag(*p, *c))
                {
                    return Err(ApiError::invalid_spec(format!(
                        "disallowed nested DICOM tag ({:04x},{:04x}) inside sequence ({:04x},{:04x})",
                        child.0, child.1, parent.0, parent.1
                    )));
                }
                if parsed.image_type.first().map(String::as_str) != Some("DERIVED") {
                    return Err(ApiError::invalid_spec(
                        "derivedMR ImageType (0008,0008) must begin with DERIVED",
                    ));
                }
                if parsed.derivation_description.trim().is_empty() {
                    return Err(ApiError::invalid_spec(
                        "derivedMR requires non-empty DerivationDescription (0008,2111)",
                    ));
                }
                if parsed.source_image_sop_uids.is_empty() {
                    return Err(ApiError::invalid_spec(
                        "derivedMR requires SourceImageSequence (0008,2112) referencing retrieved source instances",
                    ));
                }
                if !parsed
                    .rescale_slope
                    .is_some_and(|s| s.is_finite() && s > 0.0)
                    || !parsed.rescale_intercept.is_some_and(|i| i.is_finite())
                    || parsed.rescale_type.trim().is_empty()
                {
                    return Err(ApiError::invalid_spec(
                        "derivedMR requires finite RescaleSlope (>0), RescaleIntercept and non-empty RescaleType",
                    ));
                }
                for src_uid in &parsed.source_image_sop_uids {
                    if !all_source_objs.contains_key(src_uid.as_str()) {
                        return Err(ApiError::invalid_spec("SourceImageSequence references unknown SOPInstanceUID not in parent retrieval"));
                    }
                }
                let expected_for = spatial_input
                    .objects
                    .first()
                    .map(|o| o.frame_of_reference_uid.as_str())
                    .unwrap_or("");
                if parsed.frame_of_reference_uid.is_empty()
                    || parsed.frame_of_reference_uid != expected_for
                {
                    return Err(ApiError::invalid_spec(
                        "derivedMR FrameOfReferenceUID does not match spatial reference series",
                    ));
                }
                let ref_obj = parsed
                    .source_image_sop_uids
                    .iter()
                    .find_map(|u| {
                        spatial_input
                            .objects
                            .iter()
                            .find(|o| o.sop_instance_uid == *u)
                    })
                    .ok_or_else(|| {
                        ApiError::invalid_spec(
                            "derivedMR SourceImageSequence must reference a frame from the spatialReferenceRole series",
                        )
                    })?;
                let Some(ref_frame) = ref_obj.frames.first() else {
                    return Err(ApiError::invalid_spec(
                        "referenced source frame geometry missing",
                    ));
                };
                if parsed.rows != ref_frame.rows || parsed.columns != ref_frame.columns {
                    return Err(ApiError::invalid_spec(
                        "derivedMR dimensions (Rows/Columns) do not match referenced source frame",
                    ));
                }
                match (parsed.pixel_spacing, ref_frame.pixel_spacing) {
                    (Some(a), Some(b)) if approx_eq_slice(&a, &b, 1e-4) => {}
                    _ => {
                        return Err(ApiError::invalid_spec(
                            "derivedMR PixelSpacing does not match referenced source frame",
                        ));
                    }
                }
                match (
                    parsed.image_position_patient,
                    ref_frame.image_position_patient,
                ) {
                    (Some(a), Some(b)) if approx_eq_slice(&a, &b, 1e-3) => {}
                    _ => {
                        return Err(ApiError::invalid_spec(
                            "derivedMR ImagePositionPatient does not match referenced source frame",
                        ));
                    }
                }
                match (
                    parsed.image_orientation_patient,
                    ref_frame.image_orientation_patient,
                ) {
                    (Some(a), Some(b)) if approx_eq_slice(&a, &b, 1e-4) => {}
                    _ => {
                        return Err(ApiError::invalid_spec(
                            "derivedMR ImageOrientationPatient does not match referenced source frame",
                        ));
                    }
                }
                Ok((parsed.source_image_sop_uids.clone(), Vec::new()))
            }
            "seg" => {
                if !is_valid_dicom_date(&parsed.content_date)
                    || !is_valid_dicom_time(&parsed.content_time)
                {
                    return Err(ApiError::invalid_spec(
                        "seg export requires valid Type 1 ContentDate (0008,0023) and ContentTime (0008,0033)",
                    ));
                }
                if parsed.sop_class_uid != SOP_SEG_STORAGE {
                    return Err(ApiError::invalid_spec(
                        "seg export requires Segmentation Storage SOPClassUID",
                    ));
                }
                if !parsed.modality.eq_ignore_ascii_case("SEG") {
                    return Err(ApiError::invalid_spec("seg export requires Modality=SEG"));
                }
                if !parsed.has_pixel_data {
                    return Err(ApiError::invalid_spec("seg export must contain PixelData"));
                }
                if let Some(bad) = parsed
                    .top_level_tags
                    .iter()
                    .find(|tag| !is_allowed_seg_tag(**tag))
                {
                    return Err(ApiError::invalid_spec(format!(
                        "disallowed DICOM tag ({:04x},{:04x}) for seg export",
                        bad.0, bad.1
                    )));
                }
                if let Some((parent, child)) = parsed
                    .nested_tags
                    .iter()
                    .find(|(p, c)| !is_allowed_seg_nested_tag(*p, *c))
                {
                    return Err(ApiError::invalid_spec(format!(
                        "disallowed nested DICOM tag ({:04x},{:04x}) inside sequence ({:04x},{:04x}) for seg export",
                        child.0, child.1, parent.0, parent.1
                    )));
                }
                if parsed.image_type.first().map(String::as_str) != Some("DERIVED") {
                    return Err(ApiError::invalid_spec(
                        "seg ImageType (0008,0008) must begin with DERIVED",
                    ));
                }
                if parsed.segmentation_type != "BINARY" {
                    return Err(ApiError::invalid_spec(
                        "seg export requires SegmentationType=BINARY",
                    ));
                }
                let expected_for = spatial_input
                    .objects
                    .first()
                    .map(|o| o.frame_of_reference_uid.as_str())
                    .unwrap_or("");
                if parsed.frame_of_reference_uid.is_empty()
                    || parsed.frame_of_reference_uid != expected_for
                {
                    return Err(ApiError::invalid_spec(
                        "seg FrameOfReferenceUID does not match spatial reference series",
                    ));
                }
                let Some(ref_obj0) = spatial_input.objects.first() else {
                    return Err(ApiError::invalid_spec(
                        "spatial reference series has no objects",
                    ));
                };
                let Some(ref_frame0) = ref_obj0.frames.first() else {
                    return Err(ApiError::invalid_spec(
                        "referenced source frame geometry missing",
                    ));
                };
                if parsed.rows != ref_frame0.rows || parsed.columns != ref_frame0.columns {
                    return Err(ApiError::invalid_spec(
                        "seg dimensions (Rows/Columns) do not match spatial reference series",
                    ));
                }

                // Validate SegmentSequence (0062,0002).
                let Some(seg_seq) = parsed.sequences.get(&(0x0062, 0x0002)) else {
                    return Err(ApiError::invalid_spec(
                        "seg export requires non-empty SegmentSequence (0062,0002)",
                    ));
                };
                if seg_seq.is_empty() {
                    return Err(ApiError::invalid_spec(
                        "seg export requires at least one segment in SegmentSequence",
                    ));
                }
                let mut valid_segment_numbers = BTreeSet::new();
                for seg_item in seg_seq {
                    let Some(seg_num) = item_u16(seg_item, (0x0062, 0x0004)) else {
                        return Err(ApiError::invalid_spec(
                            "SegmentSequence item missing SegmentNumber (0062,0004)",
                        ));
                    };
                    if seg_num == 0 || !valid_segment_numbers.insert(seg_num) {
                        return Err(ApiError::invalid_spec(
                            "SegmentSequence contains zero or duplicate SegmentNumber",
                        ));
                    }
                    if item_ascii(seg_item, (0x0062, 0x0005))
                        .map(|s| s.is_empty())
                        .unwrap_or(true)
                    {
                        return Err(ApiError::invalid_spec(
                            "SegmentSequence item missing SegmentLabel (0062,0005)",
                        ));
                    }
                    let has_code = |seq_tag: (u16, u16)| {
                        item_seq(seg_item, seq_tag)
                            .and_then(|s| s.first())
                            .is_some_and(|c| {
                                item_ascii(c, (0x0008, 0x0100)).is_some_and(|v| !v.is_empty())
                                    && item_ascii(c, (0x0008, 0x0102))
                                        .is_some_and(|v| !v.is_empty())
                                    && item_ascii(c, (0x0008, 0x0104))
                                        .is_some_and(|v| !v.is_empty())
                            })
                    };
                    if !has_code((0x0062, 0x0003)) || !has_code((0x0062, 0x000F)) {
                        return Err(ApiError::invalid_spec(
                            "SegmentSequence item requires SegmentedPropertyCategoryCodeSequence and SegmentedPropertyTypeCodeSequence",
                        ));
                    }
                }
                for expected_num in 1..=(seg_seq.len() as u16) {
                    if !valid_segment_numbers.contains(&expected_num) {
                        return Err(ApiError::invalid_spec(format!(
                            "SegmentSequence SegmentNumber values must be contiguous starting at 1 (missing {expected_num})"
                        )));
                    }
                }

                // Validate SharedFunctionalGroupsSequence (5200,9229).
                let shared = parsed
                    .sequences
                    .get(&(0x5200, 0x9229))
                    .and_then(|s| s.first())
                    .ok_or_else(|| {
                        ApiError::invalid_spec(
                            "seg export requires SharedFunctionalGroupsSequence (5200,9229)",
                        )
                    })?;
                let seg_iop = item_seq(shared, (0x0020, 0x9116))
                    .and_then(|s| s.first())
                    .and_then(|i| item_ds_vec(i, (0x0020, 0x0037), 6));
                let pm_item = item_seq(shared, (0x0028, 0x9110)).and_then(|s| s.first());
                let seg_ps = pm_item.and_then(|i| item_ds_vec(i, (0x0028, 0x0030), 2));
                let seg_st = pm_item
                    .and_then(|i| item_ds_vec(i, (0x0018, 0x0050), 1))
                    .and_then(|v| v.first().copied());
                let ref_iop = match (seg_iop, ref_frame0.image_orientation_patient) {
                    (Some(a), Some(b)) if approx_eq_slice(&a, &b, 1e-4) => b,
                    _ => {
                        return Err(ApiError::invalid_spec(
                            "seg SharedFunctionalGroups ImageOrientationPatient does not match spatial reference series",
                        ));
                    }
                };
                match (seg_ps, ref_frame0.pixel_spacing) {
                    (Some(a), Some(b)) if approx_eq_slice(&a, &b, 1e-4) => {}
                    _ => {
                        return Err(ApiError::invalid_spec(
                            "seg SharedFunctionalGroups PixelSpacing does not match spatial reference series",
                        ));
                    }
                }
                let slice_normal = [
                    ref_iop[1] * ref_iop[5] - ref_iop[2] * ref_iop[4],
                    ref_iop[2] * ref_iop[3] - ref_iop[0] * ref_iop[5],
                    ref_iop[0] * ref_iop[4] - ref_iop[1] * ref_iop[3],
                ];
                let expected_slice_thickness = ref_obj0.slice_thickness.or_else(|| {
                    let mut projs: Vec<f64> = spatial_input
                        .objects
                        .iter()
                        .filter_map(|o| o.frames.first().and_then(|f| f.image_position_patient))
                        .map(|p| {
                            p[0] * slice_normal[0] + p[1] * slice_normal[1] + p[2] * slice_normal[2]
                        })
                        .collect();
                    projs.sort_by(|a, b| a.total_cmp(b));
                    projs.dedup_by(|a, b| (*a - *b).abs() < 1e-3);
                    if projs.len() >= 2 {
                        Some((projs[1] - projs[0]).abs())
                    } else {
                        ref_obj0.spacing_between_slices
                    }
                });
                let Some(got_st) = seg_st.filter(|v| v.is_finite() && *v > 0.0) else {
                    return Err(ApiError::invalid_spec(
                        "seg SharedFunctionalGroups PixelMeasuresSequence requires positive finite SliceThickness (0018,0050)",
                    ));
                };
                if let Some(exp_st) = expected_slice_thickness {
                    let st_tol = 0.05_f64.max(node.geometry_tolerance_mm);
                    if (got_st - exp_st).abs() > st_tol {
                        return Err(ApiError::invalid_spec(format!(
                            "seg SharedFunctionalGroups SliceThickness ({got_st}) does not match spatial reference series ({exp_st})"
                        )));
                    }
                }

                // Validate PerFrameFunctionalGroupsSequence (5200,9230).
                let per_frame = parsed.sequences.get(&(0x5200, 0x9230)).ok_or_else(|| {
                    ApiError::invalid_spec(
                        "seg export requires PerFrameFunctionalGroupsSequence (5200,9230)",
                    )
                })?;
                if per_frame.len() != parsed.number_of_frames as usize {
                    return Err(ApiError::invalid_spec(
                        "seg PerFrameFunctionalGroupsSequence length must match NumberOfFrames",
                    ));
                }
                let spatial_objs: BTreeMap<&str, &RetrievedObjectRecord> = spatial_input
                    .objects
                    .iter()
                    .map(|o| (o.sop_instance_uid.as_str(), o))
                    .collect();
                let mut ref_sops_set = BTreeSet::new();
                let mut seen_seg_planes: BTreeSet<(u16, i64, i64, i64)> = BTreeSet::new();
                let mut frame_plane_entries: Vec<(u16, i64, Option<Vec<u32>>)> =
                    Vec::with_capacity(per_frame.len());
                let mut active_plane_projs: BTreeSet<i64> = BTreeSet::new();
                for pf in per_frame {
                    let seg_num = item_seq(pf, (0x0062, 0x000A))
                        .and_then(|s| s.first())
                        .and_then(|i| item_u16(i, (0x0062, 0x000B)))
                        .ok_or_else(|| {
                            ApiError::invalid_spec(
                                "seg per-frame group missing ReferencedSegmentNumber (0062,000B)",
                            )
                        })?;
                    if !valid_segment_numbers.contains(&seg_num) {
                        return Err(ApiError::invalid_spec(
                            "seg per-frame ReferencedSegmentNumber is not defined in SegmentSequence",
                        ));
                    }
                    let ipp = item_seq(pf, (0x0020, 0x9113))
                        .and_then(|s| s.first())
                        .and_then(|i| item_ds_vec(i, (0x0020, 0x0032), 3))
                        .ok_or_else(|| {
                            ApiError::invalid_spec(
                                "seg per-frame group missing PlanePositionSequence ImagePositionPatient",
                            )
                        })?;
                    let src_uid = item_seq(pf, (0x0008, 0x9124))
                        .and_then(|s| s.first())
                        .and_then(|d| item_seq(d, (0x0008, 0x2112)))
                        .and_then(|s| s.first())
                        .and_then(|r| item_ascii(r, (0x0008, 0x1155)))
                        .filter(|u| !u.is_empty())
                        .ok_or_else(|| {
                            ApiError::invalid_spec(
                                "seg per-frame group missing DerivationImageSequence -> SourceImageSequence reference",
                            )
                        })?;
                    let Some(src_obj) = spatial_objs.get(src_uid.as_str()) else {
                        return Err(ApiError::invalid_spec("seg frame references unknown source SOPInstanceUID not in spatialReferenceRole"));
                    };
                    let Some(src_frame) = src_obj.frames.first() else {
                        return Err(ApiError::invalid_spec(
                            "referenced source frame geometry missing",
                        ));
                    };
                    match src_frame.image_position_patient {
                        Some(ref_ipp) if approx_eq_slice(&ipp, &ref_ipp, 1e-3) => {}
                        _ => {
                            return Err(ApiError::invalid_spec(
                                "seg per-frame ImagePositionPatient does not match referenced source frame",
                            ));
                        }
                    }
                    let plane_key = (
                        seg_num,
                        (ipp[0] * 1000.0).round() as i64,
                        (ipp[1] * 1000.0).round() as i64,
                        (ipp[2] * 1000.0).round() as i64,
                    );
                    if !seen_seg_planes.insert(plane_key) {
                        return Err(ApiError::invalid_spec(
                            "seg export contains duplicate (SegmentNumber, ImagePositionPatient) frame",
                        ));
                    }
                    let proj_key = ((ipp[0] * slice_normal[0]
                        + ipp[1] * slice_normal[1]
                        + ipp[2] * slice_normal[2])
                        * 1000.0)
                        .round() as i64;
                    active_plane_projs.insert(proj_key);
                    let dim_idx_vals = item_seq(pf, (0x0020, 0x9111))
                        .and_then(|s| s.first())
                        .and_then(|fc| item_u32_vec(fc, (0x0020, 0x9157)));
                    frame_plane_entries.push((seg_num, proj_key, dim_idx_vals));
                    ref_sops_set.insert(src_uid);
                }

                let plane_ranks: BTreeMap<i64, u32> = active_plane_projs
                    .iter()
                    .enumerate()
                    .map(|(i, &k)| (k, (i + 1) as u32))
                    .collect();
                for (seg_num, proj_key, dim_idx_vals) in frame_plane_entries {
                    let expected_rank = plane_ranks[&proj_key];
                    let Some(vals) = dim_idx_vals else {
                        return Err(ApiError::invalid_spec(
                            "seg per-frame FrameContentSequence requires DimensionIndexValues (0020,9157)",
                        ));
                    };
                    if vals.len() != 2 || vals[0] != seg_num as u32 || vals[1] != expected_rank {
                        return Err(ApiError::invalid_spec(format!(
                            "seg per-frame DimensionIndexValues {:?} must equal [{seg_num}, {expected_rank}]",
                            vals
                        )));
                    }
                }

                // Validate ReferencedSeriesSequence (0008,1115) references only retrieved series/instances.
                let ref_series_seq = parsed.sequences.get(&(0x0008, 0x1115)).ok_or_else(|| {
                    ApiError::invalid_spec(
                        "seg export requires ReferencedSeriesSequence (0008,1115)",
                    )
                })?;
                if ref_series_seq.is_empty() {
                    return Err(ApiError::invalid_spec(
                        "seg ReferencedSeriesSequence must not be empty",
                    ));
                }
                for ser_item in ref_series_seq {
                    let ser_uid = item_ascii(ser_item, (0x0020, 0x000E)).unwrap_or_default();
                    if ser_uid != spatial_input.series_instance_uid {
                        return Err(ApiError::invalid_spec(
                            "seg ReferencedSeriesSequence references unexpected SeriesInstanceUID",
                        ));
                    }
                    for inst in item_seq(ser_item, (0x0008, 0x114A)).unwrap_or(&[]) {
                        let uid = item_ascii(inst, (0x0008, 0x1155)).unwrap_or_default();
                        if !spatial_objs.contains_key(uid.as_str()) {
                            return Err(ApiError::invalid_spec(
                                "seg ReferencedInstanceSequence contains unknown SOPInstanceUID",
                            ));
                        }
                    }
                }
                Ok((
                    ref_sops_set.into_iter().collect(),
                    valid_segment_numbers.into_iter().collect(),
                ))
            }
            "sr" => {
                if !is_valid_dicom_date(&parsed.content_date)
                    || !is_valid_dicom_time(&parsed.content_time)
                {
                    return Err(ApiError::invalid_spec(
                        "sr export requires valid Type 1 ContentDate (0008,0023) and ContentTime (0008,0033)",
                    ));
                }
                if parsed.sop_class_uid != SOP_COMPREHENSIVE_SR_STORAGE
                    && parsed.sop_class_uid != SOP_ENHANCED_SR_STORAGE
                {
                    return Err(ApiError::invalid_spec(
                        "sr export requires Comprehensive SR or Enhanced SR SOPClassUID",
                    ));
                }
                if !parsed.modality.eq_ignore_ascii_case("SR") {
                    return Err(ApiError::invalid_spec("sr export requires Modality=SR"));
                }
                if parsed.has_pixel_data {
                    return Err(ApiError::invalid_spec(
                        "sr export must not contain PixelData",
                    ));
                }
                if let Some(bad) = parsed
                    .top_level_tags
                    .iter()
                    .find(|tag| !is_allowed_sr_tag(**tag))
                {
                    return Err(ApiError::invalid_spec(format!(
                        "disallowed DICOM tag ({:04x},{:04x}) for sr export",
                        bad.0, bad.1
                    )));
                }
                if let Some((parent, child)) = parsed
                    .nested_tags
                    .iter()
                    .find(|(p, c)| !is_allowed_sr_nested_tag(*p, *c))
                {
                    return Err(ApiError::invalid_spec(format!(
                        "disallowed nested DICOM tag ({:04x},{:04x}) inside sequence ({:04x},{:04x}) for sr export",
                        child.0, child.1, parent.0, parent.1
                    )));
                }
                if parsed.value_type != "CONTAINER" || parsed.continuity_of_content != "SEPARATE" {
                    return Err(ApiError::invalid_spec(
                        "sr root requires ValueType=CONTAINER and ContinuityOfContent=SEPARATE",
                    ));
                }
                if parsed.completion_flag != "COMPLETE" || parsed.verification_flag != "UNVERIFIED"
                {
                    return Err(ApiError::invalid_spec(
                        "sr requires CompletionFlag=COMPLETE and VerificationFlag=UNVERIFIED",
                    ));
                }
                let root_concept = parsed
                    .sequences
                    .get(&(0x0040, 0xA043))
                    .and_then(|s| s.first());
                let is_tid1500_title = root_concept.is_some_and(|c| {
                    item_ascii(c, (0x0008, 0x0100)).as_deref() == Some("126000")
                        && item_ascii(c, (0x0008, 0x0102)).as_deref() == Some("DCM")
                });
                if !is_tid1500_title {
                    return Err(ApiError::invalid_spec(
                        "sr ConceptNameCodeSequence must be (126000, DCM, Imaging Measurement Report)",
                    ));
                }
                let tpl = parsed
                    .sequences
                    .get(&(0x0040, 0xA504))
                    .and_then(|s| s.first());
                let is_tid1500_tpl = tpl.is_some_and(|t| {
                    item_ascii(t, (0x0008, 0x0105)).as_deref() == Some("DCMR")
                        && item_ascii(t, (0x0040, 0xDB00)).as_deref() == Some("1500")
                });
                if !is_tid1500_tpl {
                    return Err(ApiError::invalid_spec(
                        "sr ContentTemplateSequence must declare MappingResource=DCMR, TemplateIdentifier=1500",
                    ));
                }

                // Collect allowed evidence (SOPInstanceUID -> expected SeriesInstanceUID).
                let mut allowed_evidence_series: BTreeMap<&str, &str> = all_source_objs
                    .iter()
                    .map(|(&sop, obj)| (sop, obj.series_instance_uid.as_str()))
                    .collect();
                if let Some(ref seg_ref) = exp.referenced_seg {
                    allowed_evidence_series.insert(
                        seg_ref.sop_instance_uid.as_str(),
                        seg_ref.series_instance_uid.as_str(),
                    );
                }

                // Validate CurrentRequestedProcedureEvidenceSequence (0040,A375).
                let evidence_seq = parsed.sequences.get(&(0x0040, 0xA375)).ok_or_else(|| {
                    ApiError::invalid_spec(
                        "sr requires CurrentRequestedProcedureEvidenceSequence (0040,A375)",
                    )
                })?;
                if evidence_seq.is_empty() {
                    return Err(ApiError::invalid_spec(
                        "sr CurrentRequestedProcedureEvidenceSequence must not be empty",
                    ));
                }
                let mut evidence_sops = BTreeSet::new();
                for study_item in evidence_seq {
                    if item_ascii(study_item, (0x0020, 0x000D)).as_deref()
                        != Some(ret.study_instance_uid.as_str())
                    {
                        return Err(ApiError::invalid_spec(
                            "sr evidence references mismatched StudyInstanceUID",
                        ));
                    }
                    for ser_item in item_seq(study_item, (0x0008, 0x1115)).unwrap_or(&[]) {
                        let ser_uid = item_ascii(ser_item, (0x0020, 0x000E)).unwrap_or_default();
                        for sop_item in item_seq(ser_item, (0x0008, 0x1199)).unwrap_or(&[]) {
                            let uid = item_ascii(sop_item, (0x0008, 0x1155)).unwrap_or_default();
                            let Some(&expected_series) = allowed_evidence_series.get(uid.as_str())
                            else {
                                return Err(ApiError::invalid_spec(
                                    "sr evidence references unauthorized SOPInstanceUID",
                                ));
                            };
                            if ser_uid != expected_series {
                                return Err(ApiError::invalid_spec(
                                    "sr evidence SeriesInstanceUID does not match referenced SOPInstanceUID",
                                ));
                            }
                            if let Some(ref seg_ref) = exp.referenced_seg {
                                if uid == seg_ref.sop_instance_uid
                                    && item_ascii(sop_item, (0x0008, 0x1150)).as_deref()
                                        != Some(SOP_SEG_STORAGE)
                                {
                                    return Err(ApiError::invalid_spec(
                                        "sr evidence entry for companion SEG must declare Segmentation Storage SOPClassUID",
                                    ));
                                }
                            }
                            evidence_sops.insert(uid);
                        }
                    }
                }
                if evidence_sops.is_empty() {
                    return Err(ApiError::invalid_spec(
                        "sr CurrentRequestedProcedureEvidenceSequence must reference at least one source instance",
                    ));
                }

                // Walk ContentSequence to verify TID 1500 structure, coded NUMs, relationships, and evidence-backed SOP refs.
                fn has_valid_code(item: &DicomItem, seq_tag: (u16, u16)) -> bool {
                    item_seq(item, seq_tag)
                        .and_then(|s| s.first())
                        .is_some_and(|c| {
                            item_ascii(c, (0x0008, 0x0100)).is_some_and(|v| !v.is_empty())
                                && item_ascii(c, (0x0008, 0x0102)).is_some_and(|v| !v.is_empty())
                                && item_ascii(c, (0x0008, 0x0104)).is_some_and(|v| !v.is_empty())
                        })
                }
                fn item_concept_is(item: &DicomItem, code_val: &str, scheme: &str) -> bool {
                    item_seq(item, (0x0040, 0xA043))
                        .and_then(|s| s.first())
                        .is_some_and(|c| {
                            item_ascii(c, (0x0008, 0x0100)).as_deref() == Some(code_val)
                                && item_ascii(c, (0x0008, 0x0102)).as_deref() == Some(scheme)
                        })
                }
                fn walk_sr_content(
                    items: &[DicomItem],
                    evidence_sops: &BTreeSet<String>,
                    referenced_seg: Option<&ReferencedSegRecord>,
                    num_count: &mut usize,
                    content_sops: &mut BTreeSet<String>,
                ) -> Result<(), ApiError> {
                    for item in items {
                        let rel = item_ascii(item, (0x0040, 0xA010)).unwrap_or_default();
                        if item_concept_is(item, "363698007", "SCT") && rel != "HAS CONCEPT MOD" {
                            return Err(ApiError::invalid_spec(
                                "sr Finding Site (363698007, SCT) must use relationship HAS CONCEPT MOD",
                            ));
                        }
                        if (item_concept_is(item, "111001", "DCM")
                            || item_concept_is(item, "111002", "DCM")
                            || item_concept_is(item, "111003", "DCM"))
                            && rel != "HAS CONCEPT MOD"
                        {
                            return Err(ApiError::invalid_spec(
                                "sr Algorithm Name/Version/Parameters (TID 4019) must use relationship HAS CONCEPT MOD",
                            ));
                        }
                        if let Some(refs) = item_seq(item, (0x0008, 0x1199)) {
                            for r in refs {
                                let uid = item_ascii(r, (0x0008, 0x1155)).unwrap_or_default();
                                if !evidence_sops.contains(uid.as_str()) {
                                    return Err(ApiError::invalid_spec("sr ContentSequence references SOPInstanceUID absent from CurrentRequestedProcedureEvidenceSequence"));
                                }
                                let ref_cls = item_ascii(r, (0x0008, 0x1150)).unwrap_or_default();
                                let is_seg_ref = ref_cls == SOP_SEG_STORAGE
                                    || r.contains_key(&(0x0062, 0x000B))
                                    || referenced_seg.is_some_and(|s| uid == s.sop_instance_uid);
                                if is_seg_ref {
                                    let Some(seg_ref) = referenced_seg else {
                                        return Err(ApiError::invalid_spec(
                                            "sr ContentSequence references a SEG instance without mapping.referencedExportId",
                                        ));
                                    };
                                    if uid != seg_ref.sop_instance_uid {
                                        return Err(ApiError::invalid_spec(
                                            "sr ContentSequence SEG reference does not match companion SEG SOPInstanceUID",
                                        ));
                                    }
                                    if ref_cls != SOP_SEG_STORAGE {
                                        return Err(ApiError::invalid_spec(
                                            "sr ContentSequence SEG reference must declare Segmentation Storage SOPClassUID",
                                        ));
                                    }
                                    let Some(seg_nums) = item_u16_vec(r, (0x0062, 0x000B)) else {
                                        return Err(ApiError::invalid_spec(
                                            "sr ContentSequence SEG reference requires valid ReferencedSegmentNumber (0062,000B)",
                                        ));
                                    };
                                    for seg_num in seg_nums {
                                        if seg_num == 0
                                            || (!seg_ref.segment_numbers.is_empty()
                                                && !seg_ref.segment_numbers.contains(&seg_num))
                                        {
                                            return Err(ApiError::invalid_spec(format!(
                                                "sr ContentSequence references non-existent SegmentNumber {seg_num} in companion SEG"
                                            )));
                                        }
                                    }
                                }
                                content_sops.insert(uid);
                            }
                        }
                        if item_ascii(item, (0x0040, 0xA040)).as_deref() == Some("NUM") {
                            if !has_valid_code(item, (0x0040, 0xA043)) {
                                return Err(ApiError::invalid_spec(
                                    "sr NUM item requires coded ConceptNameCodeSequence (0040,A043)",
                                ));
                            }
                            let mv = item_seq(item, (0x0040, 0xA300))
                                .and_then(|s| s.first())
                                .ok_or_else(|| {
                                    ApiError::invalid_spec(
                                        "sr NUM item missing MeasuredValueSequence (0040,A300)",
                                    )
                                })?;
                            let Some(ds_val) = item_ascii(mv, (0x0040, 0xA30A))
                                .and_then(|s| s.parse::<f64>().ok())
                                .filter(|v| v.is_finite())
                            else {
                                return Err(ApiError::invalid_spec(
                                    "sr NUM item has missing or non-finite NumericValue (0040,A30A)",
                                ));
                            };
                            if mv.contains_key(&(0x0040, 0xA161)) {
                                let Some(fd_val) = item_f64(mv, (0x0040, 0xA161)) else {
                                    return Err(ApiError::invalid_spec(
                                        "sr NUM item has non-finite FloatingPointValue (0040,A161)",
                                    ));
                                };
                                let tol = (1e-6 * fd_val.abs().max(1.0)).max(1e-6);
                                if (ds_val - fd_val).abs() > tol {
                                    return Err(ApiError::invalid_spec(
                                        "sr NUM item NumericValue (0040,A30A) disagrees with FloatingPointValue (0040,A161)",
                                    ));
                                }
                            }
                            let unit_ok = item_seq(mv, (0x0040, 0x08EA))
                                .and_then(|s| s.first())
                                .is_some_and(|u| {
                                    item_ascii(u, (0x0008, 0x0100)).is_some_and(|v| !v.is_empty())
                                        && item_ascii(u, (0x0008, 0x0102)).as_deref()
                                            == Some("UCUM")
                                });
                            if !unit_ok {
                                return Err(ApiError::invalid_spec(
                                    "sr NUM item requires UCUM MeasurementUnitsCodeSequence (0040,08EA)",
                                ));
                            }
                            *num_count += 1;
                        }
                        if let Some(children) = item_seq(item, (0x0040, 0xA730)) {
                            walk_sr_content(
                                children,
                                evidence_sops,
                                referenced_seg,
                                num_count,
                                content_sops,
                            )?;
                        }
                    }
                    Ok(())
                }

                let content_seq = parsed.sequences.get(&(0x0040, 0xA730)).ok_or_else(|| {
                    ApiError::invalid_spec("sr requires ContentSequence (0040,A730)")
                })?;
                // Validate required TID 1500 root observation context and Imaging Measurements -> Measurement Group hierarchy.
                let has_lang = content_seq.iter().any(|i| {
                    item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("HAS CONCEPT MOD")
                        && item_concept_is(i, "121049", "DCM")
                        && has_valid_code(i, (0x0040, 0xA168))
                });
                let has_obs_type = content_seq.iter().any(|i| {
                    item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("HAS OBS CONTEXT")
                        && item_concept_is(i, "121005", "DCM")
                        && has_valid_code(i, (0x0040, 0xA168))
                });
                let has_obs_name = content_seq.iter().any(|i| {
                    item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("HAS OBS CONTEXT")
                        && item_concept_is(i, "121013", "DCM")
                        && item_ascii(i, (0x0040, 0xA160)).is_some_and(|s| !s.is_empty())
                });
                if !has_lang || !has_obs_type || !has_obs_name {
                    return Err(ApiError::invalid_spec(
                        "sr TID 1500 root requires Language (121049), Observer Type (121005), and Device Observer Name (121013) observation context",
                    ));
                }
                let img_meas = content_seq
                    .iter()
                    .find(|i| {
                        item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("CONTAINS")
                            && item_ascii(i, (0x0040, 0xA040)).as_deref() == Some("CONTAINER")
                            && item_concept_is(i, "126010", "DCM")
                    })
                    .ok_or_else(|| {
                        ApiError::invalid_spec(
                            "sr TID 1500 requires CONTAINS Imaging Measurements (126010, DCM) container",
                        )
                    })?;
                let groups: Vec<&DicomItem> = item_seq(img_meas, (0x0040, 0xA730))
                    .unwrap_or(&[])
                    .iter()
                    .filter(|i| {
                        item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("CONTAINS")
                            && item_ascii(i, (0x0040, 0xA040)).as_deref() == Some("CONTAINER")
                            && item_concept_is(i, "125007", "DCM")
                    })
                    .collect();
                if groups.is_empty() {
                    return Err(ApiError::invalid_spec(
                        "sr TID 1500 Imaging Measurements requires at least one Measurement Group (125007, DCM)",
                    ));
                }
                for grp in &groups {
                    let g_children = item_seq(grp, (0x0040, 0xA730)).unwrap_or(&[]);
                    let has_trk_id = g_children.iter().any(|i| {
                        item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("HAS OBS CONTEXT")
                            && item_ascii(i, (0x0040, 0xA040)).as_deref() == Some("TEXT")
                            && item_concept_is(i, "112039", "DCM")
                            && item_ascii(i, (0x0040, 0xA160)).is_some_and(|s| !s.is_empty())
                    });
                    let has_trk_uid = g_children.iter().any(|i| {
                        item_ascii(i, (0x0040, 0xA010)).as_deref() == Some("HAS OBS CONTEXT")
                            && item_ascii(i, (0x0040, 0xA040)).as_deref() == Some("UIDREF")
                            && item_concept_is(i, "112040", "DCM")
                            && item_ascii(i, (0x0040, 0xA124)).is_some_and(|s| is_valid_uid(&s))
                    });
                    if !has_trk_id || !has_trk_uid {
                        return Err(ApiError::invalid_spec(
                            "sr Measurement Group requires Tracking Identifier (112039) and Tracking Unique Identifier (112040)",
                        ));
                    }
                    let has_src_series = g_children
                        .iter()
                        .any(|i| item_concept_is(i, "121232", "DCM"));
                    let has_ref_seg = g_children
                        .iter()
                        .any(|i| item_concept_is(i, "121191", "DCM"));
                    if has_src_series && !has_ref_seg {
                        return Err(ApiError::invalid_spec(
                            "sr Source series for segmentation (121232, DCM) is only permitted with a Referenced Segment (121191, DCM)",
                        ));
                    }
                    let group_has_num = g_children
                        .iter()
                        .any(|i| item_ascii(i, (0x0040, 0xA040)).as_deref() == Some("NUM"));
                    if !group_has_num {
                        return Err(ApiError::invalid_spec(
                            "sr Measurement Group must contain at least one NUM measurement",
                        ));
                    }
                }
                let mut num_count = 0usize;
                let mut content_sops = BTreeSet::new();
                walk_sr_content(
                    content_seq,
                    &evidence_sops,
                    exp.referenced_seg.as_ref(),
                    &mut num_count,
                    &mut content_sops,
                )?;
                if num_count == 0 {
                    return Err(ApiError::invalid_spec(
                        "sr TID 1500 report must contain at least one coded NUM measurement",
                    ));
                }
                if let Some(ref seg_ref) = exp.referenced_seg {
                    if !evidence_sops.contains(&seg_ref.sop_instance_uid)
                        || !content_sops.contains(&seg_ref.sop_instance_uid)
                    {
                        return Err(ApiError::invalid_spec(
                            "sr with mapping.referencedExportId must reference the companion SEG in both evidence and ContentSequence",
                        ));
                    }
                }
                Ok((evidence_sops.into_iter().collect(), Vec::new()))
            }
            _ => Err(ApiError::invalid_spec(format!(
                "unsupported export family '{}'",
                exp.family
            ))),
        }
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
        self.reload_external_files();

        if bytes.is_empty() {
            return Err(ApiError::invalid_spec("empty DICOM object body"));
        }
        let parsed = parse_dicom(bytes)
            .map_err(|e| ApiError::invalid_spec(format!("invalid DICOM object: {e}")))?;

        let (exp, ret) = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("export:{export_id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("export has expired"));
                }
                return Err(ApiError::not_found("no such export"));
            }
            let e = st
                .exports
                .get(export_id)
                .filter(|e| e.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such export"))?;
            if is_expired(&e.expires_at) {
                return Err(ApiError::expired("export has expired"));
            }
            if e.status != ExportStatus::Staging {
                return Err(ApiError::conflict("export is no longer in staging state"));
            }
            let r = st
                .retrievals
                .get(&e.retrieval_id)
                .ok_or_else(|| ApiError::not_found("parent retrieval missing"))?;
            (e.clone(), r.clone())
        };

        let (grant, node) = self.require_grant_cached(
            owner,
            &exp.node_id,
            PacsOperation::Store,
            Some(&exp.family),
        )?;
        if !grant.study_scope.allows_identity(
            &ret.patient_id,
            &ret.study_instance_uid,
            &ret.modalities(),
        ) {
            return Err(ApiError::forbidden(
                "destination grant no longer authorizes this study",
            ));
        }

        let slot = exp
            .slots
            .get(slot_index)
            .ok_or_else(|| ApiError::invalid_spec("slot out of range"))?;
        let (referenced_sops, segment_numbers) =
            Self::validate_export_object(&parsed, &exp, slot, &ret, &node)?;

        let digest = sha256_bytes(bytes);
        let mut st = self.state.lock().unwrap();
        let exp_mut = st
            .exports
            .get(export_id)
            .filter(|e| e.owner == owner && e.status == ExportStatus::Staging)
            .ok_or_else(|| ApiError::conflict("export is no longer in staging state"))?;
        if let Some(existing_hash) = &exp_mut.slots[slot_index].sha256 {
            if existing_hash == &digest {
                return Ok(json!({
                    "exportId": exp_mut.export_id,
                    "slot": slot_index,
                    "bytes": exp_mut.slots[slot_index].bytes,
                    "sha256": digest,
                    "sopInstanceUid": exp_mut.slots[slot_index].sop_instance_uid,
                }));
            }
            return Err(ApiError::conflict("slot already contains differing bytes"));
        }

        let stored_hash = self.store_blob(&mut st, owner, bytes, 0)?;
        let exp_mut = st
            .exports
            .get_mut(export_id)
            .ok_or_else(|| ApiError::not_found("no such export"))?;
        let slot_mut = &mut exp_mut.slots[slot_index];
        slot_mut.sha256 = Some(stored_hash.clone());
        slot_mut.bytes = bytes.len() as u64;
        slot_mut.sop_class_uid = Some(parsed.sop_class_uid);
        slot_mut.transfer_syntax_uid = Some(parsed.transfer_syntax_uid);
        slot_mut.source_image_sop_uids = referenced_sops;
        slot_mut.segment_numbers = segment_numbers;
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
        self.reload_external_files();

        let (exp, ret) = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("export:{export_id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("export has expired"));
                }
                return Err(ApiError::not_found("no such export"));
            }
            let e = st
                .exports
                .get(export_id)
                .filter(|e| e.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such export"))?;
            if is_expired(&e.expires_at) {
                return Err(ApiError::expired("export has expired"));
            }
            let r = st
                .retrievals
                .get(&e.retrieval_id)
                .ok_or_else(|| ApiError::not_found("parent retrieval missing"))?;
            (e.clone(), r.clone())
        };

        let (grant, node) = self.require_grant_cached(
            owner,
            &exp.node_id,
            PacsOperation::Store,
            Some(&exp.family),
        )?;
        if !grant.study_scope.allows_identity(
            &ret.patient_id,
            &ret.study_instance_uid,
            &ret.modalities(),
        ) {
            return Err(ApiError::forbidden(
                "destination grant no longer authorizes this study",
            ));
        }

        if exp.status == ExportStatus::Sealed {
            let st = self.state.lock().unwrap();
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

        // Re-verify every sealed slot's actual bytes against the full derivation contract
        // AND reject duplicate spatial planes (ImagePositionPatient) within one derivedMR export!
        let mut seen_planes: BTreeSet<(i64, i64, i64)> = BTreeSet::new();
        for slot in &exp.slots {
            let hash = slot.sha256.as_deref().unwrap();
            let raw = fs::read(self.blobs_dir.join(hash))
                .map_err(|_| ApiError::runner_unavailable("staged export blob missing"))?;
            if sha256_bytes(&raw) != hash {
                return Err(ApiError::conflict("staged export blob digest mismatch"));
            }
            let parsed = parse_dicom(&raw)
                .map_err(|e| ApiError::invalid_spec(format!("invalid DICOM at seal: {e}")))?;
            Self::validate_export_object(&parsed, &exp, slot, &ret, &node)?;
            if exp.family == "derivedMR" {
                if let Some([x, y, z]) = parsed.image_position_patient {
                    let key = (
                        (x * 1000.0).round() as i64,
                        (y * 1000.0).round() as i64,
                        (z * 1000.0).round() as i64,
                    );
                    if !seen_planes.insert(key) {
                        return Err(ApiError::invalid_spec(
                            "derivedMR export contains duplicate spatial plane (ImagePositionPatient)",
                        ));
                    }
                }
            }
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

        self.write_audit(
            owner,
            "export-seal",
            Some(&exp.node_id),
            Some(&exp.export_id),
            "sealed",
            None,
        )?;

        let mut st = self.state.lock().unwrap();
        let exp_mut = st
            .exports
            .get_mut(export_id)
            .filter(|e| e.owner == owner)
            .ok_or_else(|| ApiError::not_found("no such export"))?;
        if exp_mut.status == ExportStatus::Sealed {
            let sealed = exp_mut.clone();
            let priors = self.prior_deliveries(&st, &sealed);
            return Ok(sealed_export_response(&sealed, &ret, priors));
        }
        if exp_mut.status != ExportStatus::Staging {
            return Err(ApiError::conflict("export cannot be sealed"));
        }
        exp_mut.status = ExportStatus::Sealed;
        exp_mut.manifest_digest = Some(manifest_digest);
        let sealed = exp_mut.clone();
        self.persist_state(&st)?;
        let priors = self.prior_deliveries(&st, &sealed);
        Ok(sealed_export_response(&sealed, &ret, priors))
    }

    fn prior_deliveries(&self, st: &PersistedState, exp: &ExportRecord) -> Vec<Value> {
        let mut out = Vec::new();
        for other in st.exports.values() {
            if other.export_id == exp.export_id || other.owner != exp.owner {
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
    pub async fn create_delivery_transfer(
        &self,
        owner: &str,
        token: &str,
        key: &str,
        body: &Value,
    ) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        // Reload config/grants BEFORE locking `self.state` -> zero deadlock!
        self.reload_external_files();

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

        let lock = self
            .idempotency_locks
            .for_key(owner, &format!("transfers:{key}"));
        let _guard = lock.lock().await;

        let req_digest = sha256_json(body);
        if let Some(existing_tid) = self.check_idempotency(owner, "transfers", key, &req_digest)? {
            let st = self.state.lock().unwrap();
            if let Some(t) = st.transfers.get(&existing_tid) {
                if t.state == TransferState::Paused {
                    return Err(ApiError::transfer_paused(
                        "delivery transfer is paused pending operator review",
                    ));
                }
                return Ok(delivery_created_response(t));
            }
        }

        let (exp, ret) = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("export:{export_id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("export has expired"));
                }
                return Err(ApiError::not_found("no such export"));
            }
            let e = st
                .exports
                .get(export_id)
                .filter(|e| e.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such export"))?;
            if is_expired(&e.expires_at) {
                return Err(ApiError::expired("export has expired"));
            }
            if e.status != ExportStatus::Sealed {
                return Err(ApiError::conflict("export must be sealed before transfer"));
            }
            if e.manifest_digest.as_deref() != Some(manifest_digest) {
                return Err(ApiError::conflict(
                    "manifestDigest does not match sealed export",
                ));
            }
            let r = st
                .retrievals
                .get(&e.retrieval_id)
                .ok_or_else(|| ApiError::not_found("parent retrieval missing"))?;
            (e.clone(), r.clone())
        };

        let (grant, node) = self.require_grant_cached(
            owner,
            &exp.node_id,
            PacsOperation::Store,
            Some(&exp.family),
        )?;
        if !grant.study_scope.allows_identity(
            &ret.patient_id,
            &ret.study_instance_uid,
            &ret.modalities(),
        ) {
            return Err(ApiError::forbidden(
                "destination grant no longer authorizes this study",
            ));
        }

        if exp.family == "sr" {
            if let Some(ref seg_ref) = exp.referenced_seg {
                let seg_delivered = {
                    let st = self.state.lock().unwrap();
                    let live_accepted = st.transfers.values().any(|t| {
                        t.direction == TransferDirection::Delivery
                            && t.owner == owner
                            && t.node_id == exp.node_id
                            && t.resource_id == seg_ref.export_id
                            && t.state == TransferState::Accepted
                            && st.exports.get(&seg_ref.export_id).is_some_and(|se| {
                                se.destination_identity == node.destination_identity
                            })
                    });
                    if live_accepted {
                        true
                    } else {
                        let prot = self.protected.lock().unwrap();
                        prot.iter().any(|p| {
                            p.owner == owner
                                && p.destination_identity == node.destination_identity
                                && p.family == "seg"
                                && p.series_instance_uid == seg_ref.series_instance_uid
                                && p.sop_instance_uids.contains(&seg_ref.sop_instance_uid)
                                && p.outcome == TransferState::Accepted
                        })
                    }
                };
                if !seg_delivered
                    || exp.destination_identity != node.destination_identity
                    || (!seg_ref.destination_identity.is_empty()
                        && seg_ref.destination_identity != node.destination_identity)
                {
                    return Err(ApiError::conflict(
                        "companion SEG export must be accepted by the same destination identity before delivering a referencing SR",
                    ));
                }
            }
        }

        if let Some(existing_tid) = &exp.transfer_id {
            let mut st = self.state.lock().unwrap();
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
            || node.destination_identity != exp.destination_identity
        {
            return Err(ApiError::profile_changed(
                "destination profileRevision or destinationIdentity changed; renewed review required",
            ));
        }

        let transfer_id = new_job_id();
        self.write_audit(
            owner,
            "delivery-create",
            Some(&exp.node_id),
            Some(&transfer_id),
            "queued",
            None,
        )?;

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
            operator_authorized_resume: false,
        };
        let mut resp = delivery_created_response(&transfer);
        let mut should_enqueue = false;
        {
            let mut st = self.state.lock().unwrap();
            let existing_tid = {
                let e = st
                    .exports
                    .get(export_id)
                    .filter(|e| e.owner == owner)
                    .ok_or_else(|| ApiError::not_found("no such export"))?;
                if e.status != ExportStatus::Sealed {
                    return Err(ApiError::conflict("export must be sealed before transfer"));
                }
                e.transfer_id.clone()
            };
            if let Some(tid) = existing_tid {
                if let Some(existing_t) = st.transfers.get(&tid).cloned() {
                    if existing_t.state == TransferState::Paused {
                        return Err(ApiError::transfer_paused(
                            "delivery transfer is paused; operator authorization is required to resume",
                        ));
                    }
                    resp = delivery_created_response(&existing_t);
                    Self::save_idempotency(
                        &mut st,
                        owner,
                        "transfers",
                        key,
                        &req_digest,
                        &tid,
                        &existing_t.expires_at,
                    );
                    self.persist_state(&st)?;
                }
            } else {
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
                if let Err(err) = self.persist_state(&st) {
                    st.exports.get_mut(export_id).unwrap().transfer_id = None;
                    st.transfers.remove(&transfer_id);
                    st.idempotency.remove(&format!("{owner}:transfers:{key}"));
                    return Err(err);
                }
                should_enqueue = true;
            }
        }
        if should_enqueue {
            let _ = self.work_tx.send(WorkItem::Deliver { transfer_id });
        }
        Ok(resp)
    }

    async fn run_delivery(&self, transfer_id: &str) {
        let Some(active_guard) = self.try_acquire_active(transfer_id) else {
            return;
        };
        self.reload_external_files();

        let (owner, node_id, export_id, expected_rev, starting_state) = {
            let mut st = self.state.lock().unwrap();
            let (info, clear_dirty) = {
                let Some(t) = st.transfers.get_mut(transfer_id) else {
                    return;
                };
                if !matches!(t.state, TransferState::Queued | TransferState::Reconciling) {
                    return;
                }
                let was_auth = t.operator_authorized_resume;
                if was_auth {
                    t.operator_authorized_resume = false;
                }
                (
                    (
                        t.owner.clone(),
                        t.node_id.clone(),
                        t.resource_id.clone(),
                        t.profile_revision.clone(),
                        t.state,
                    ),
                    was_auth,
                )
            };
            if clear_dirty && self.persist_state(&st).is_err() {
                self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                return;
            }
            info
        };

        let check_dispatch_auth = || {
            if active_guard.pause_requested.load(Ordering::Acquire)
                || !self.sessions.is_archive_eligible(&owner, None)
            {
                return None;
            }
            let (exp, ret, rev_auths, paused, t_expires) = {
                let st = self.state.lock().unwrap();
                let e = st.exports.get(&export_id)?;
                let r = st.retrievals.get(&e.retrieval_id)?;
                let t = st.transfers.get(transfer_id)?;
                (
                    e.clone(),
                    r.clone(),
                    t.revision_authorizations.clone(),
                    t.state == TransferState::Paused,
                    t.expires_at.clone(),
                )
            };
            if paused || is_expired(&exp.expires_at) || is_expired(&t_expires) {
                return None;
            }
            let (grant, node) = self
                .require_grant_cached(&owner, &node_id, PacsOperation::Store, Some(&exp.family))
                .ok()?;
            if !grant.study_scope.allows_identity(
                &ret.patient_id,
                &ret.study_instance_uid,
                &ret.modalities(),
            ) {
                return None;
            }
            if node.destination_identity != exp.destination_identity {
                return None;
            }
            if exp.family == "sr" {
                if let Some(ref seg_ref) = exp.referenced_seg {
                    if !seg_ref.destination_identity.is_empty()
                        && seg_ref.destination_identity != node.destination_identity
                    {
                        return None;
                    }
                }
            }
            let rev_ok = node.profile_revision == expected_rev
                || rev_auths.iter().any(|a| {
                    a.profile_revision == node.profile_revision
                        && Some(a.manifest_digest.as_str()) == exp.manifest_digest.as_deref()
                });
            if !rev_ok {
                return None;
            }
            self.adapter(&node_id)
        };

        let check_retrieve_verify_grant = || {
            let ret = {
                let st = self.state.lock().unwrap();
                let e = st.exports.get(&export_id)?;
                st.retrievals.get(&e.retrieval_id)?.clone()
            };
            let (grant, _node) = self
                .require_grant_cached(&owner, &node_id, PacsOperation::Retrieve, None)
                .ok()?;
            grant
                .study_scope
                .allows_identity(&ret.patient_id, &ret.study_instance_uid, &ret.modalities())
                .then_some(())
        };

        if check_dispatch_auth().is_none() {
            self.pause_transfer(transfer_id, Some(&active_guard));
            return;
        }

        // If reconciling, first promote any unresolved persisted dispatch intent to Unknown,
        // then probe destination by reserved UIDs (positive match -> Accepted).
        if starting_state == TransferState::Reconciling {
            let (study_uid, series_uid, unknown_slots) = {
                let mut st = self.state.lock().unwrap();
                let Some(exp) = st.exports.get(&export_id).cloned() else {
                    return;
                };
                let Some(ret) = st.retrievals.get(&exp.retrieval_id).cloned() else {
                    return;
                };
                let (changed, list) = {
                    let Some(t) = st.transfers.get_mut(transfer_id) else {
                        return;
                    };
                    let mut changed = false;
                    for o in &mut t.objects {
                        if o.status == SlotTransferStatus::Unsent && o.dispatch_intent_persisted {
                            o.status = SlotTransferStatus::Unknown;
                            o.error = Some("prior dispatch intent unresolved".into());
                            changed = true;
                        }
                    }
                    if changed {
                        t.sequence += 1;
                    }
                    let list: Vec<(usize, String)> = t
                        .objects
                        .iter()
                        .filter(|o| o.status == SlotTransferStatus::Unknown)
                        .map(|o| (o.slot, o.sop_instance_uid.clone()))
                        .collect();
                    (changed, list)
                };
                if changed && self.persist_state(&st).is_err() {
                    self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                    return;
                }
                (ret.study_instance_uid, exp.series_instance_uid, list)
            };
            for (slot, sop) in unknown_slots {
                self.reload_external_files();
                let Some(reconcile_adapter) = check_dispatch_auth() else {
                    self.pause_transfer(transfer_id, Some(&active_guard));
                    return;
                };
                if reconcile_adapter
                    .verify_query(&study_uid, &series_uid, &sop)
                    .await
                    .unwrap_or(false)
                {
                    let mut st = self.state.lock().unwrap();
                    if let Some(t) = st.transfers.get_mut(transfer_id) {
                        if let Some(o) = t.objects.iter_mut().find(|o| o.slot == slot) {
                            o.status = SlotTransferStatus::Accepted;
                            o.error = None;
                        }
                        t.sequence += 1;
                        if self.persist_state(&st).is_err() {
                            self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                            return;
                        }
                    }
                }
            }
        }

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
            if t.state == TransferState::Paused {
                return;
            }
            if t.cancellation_requested {
                (Vec::new(), ret.study_instance_uid, exp.series_instance_uid)
            } else {
                t.state = TransferState::Sending;
                t.sequence += 1;
                let mut pending = Vec::new();
                for o in &mut t.objects {
                    if o.status == SlotTransferStatus::Unsent {
                        if o.dispatch_intent_persisted {
                            o.status = SlotTransferStatus::Unknown;
                            o.error = Some("prior dispatch intent unresolved".into());
                        } else if let Some(hash) =
                            exp.slots.get(o.slot).and_then(|s| s.sha256.clone())
                        {
                            pending.push((o.slot, o.sop_instance_uid.clone(), hash));
                        }
                    }
                }
                let snap = t.clone();
                if self.persist_state(&st).is_err() {
                    self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                    return;
                }
                drop(st);
                self.emit_transfer_state(&snap, false);
                (pending, ret.study_instance_uid, exp.series_instance_uid)
            }
        };

        let mut last_op_id: Option<String> = None;
        for (slot, sop_uid, hash) in slots_to_send {
            if self.is_transfer_cancelled_or_paused(transfer_id) {
                break;
            }
            // Reload config and re-resolve BOTH revision authorization AND adapter before every slot!
            self.reload_external_files();
            let Some(slot_adapter) = check_dispatch_auth() else {
                self.pause_transfer(transfer_id, Some(&active_guard));
                return;
            };

            {
                let mut st = self.state.lock().unwrap();
                if active_guard.pause_requested.load(Ordering::Acquire)
                    || st.transfers.get(transfer_id).is_none_or(|t| {
                        t.cancellation_requested || t.state != TransferState::Sending
                    })
                {
                    break;
                }
                if let Some(t) = st.transfers.get_mut(transfer_id) {
                    if let Some(o) = t.objects.iter_mut().find(|o| o.slot == slot) {
                        if o.dispatch_intent_persisted || o.status != SlotTransferStatus::Unsent {
                            continue;
                        }
                        o.dispatch_intent_persisted = true;
                    }
                    if self.persist_state(&st).is_err() {
                        if let Some(t) = st.transfers.get_mut(transfer_id) {
                            if let Some(o) = t.objects.iter_mut().find(|o| o.slot == slot) {
                                o.dispatch_intent_persisted = false;
                            }
                        }
                        self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                        return;
                    }
                }
            }

            let blob_bytes = match fs::read(self.blobs_dir.join(&hash)) {
                Ok(b) => b,
                Err(_) => {
                    self.pause_transfer(transfer_id, Some(&active_guard));
                    return;
                }
            };

            let receipt = match slot_adapter.store_object(slot, &sop_uid, &blob_bytes).await {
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
                        "adapter": slot_adapter.kind_name(),
                        "operationId": last_op_id,
                    }));
                    t.sequence += 1;
                    Some(t.clone())
                } else {
                    None
                };
                if self.persist_state(&st).is_err() {
                    self.storage_failure_locked(&mut st, transfer_id, Some(&active_guard));
                    return;
                }
                snap
            };
            if let Some(t) = snap {
                self.emit_transfer_state(&t, false);
            }
        }

        let (all_accepted, verify_query_configured, verify_read_back_configured) = {
            let st = self.state.lock().unwrap();
            let all_acc = st.transfers.get(transfer_id).is_some_and(|t| {
                t.state != TransferState::Paused
                    && !t.objects.is_empty()
                    && t.objects.iter().all(|o| {
                        matches!(
                            o.status,
                            SlotTransferStatus::Accepted | SlotTransferStatus::AcceptedWithWarning
                        )
                    })
            });
            let node_cfg = self.node_config_cached(&node_id);
            let supports_query = node_cfg.as_ref().is_some_and(|n| {
                n.verification
                    .contains(&super::config::VerificationMethod::Query)
            });
            let supports_rb = node_cfg.as_ref().is_some_and(|n| {
                n.verification
                    .contains(&super::config::VerificationMethod::ReadBack)
            });
            (all_acc, supports_query, supports_rb)
        };
        let mut query_evidence = None;
        if all_accepted && verify_query_configured {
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
            let mut query_adapter_kind = "unknown";
            for sop in &sops {
                self.reload_external_files();
                let Some(q_adapter) = check_dispatch_auth() else {
                    self.pause_transfer(transfer_id, Some(&active_guard));
                    return;
                };
                query_adapter_kind = q_adapter.kind_name();
                if q_adapter
                    .verify_query(&study_uid, &series_uid, sop)
                    .await
                    .unwrap_or(false)
                {
                    found += 1;
                }
            }
            query_evidence = Some(json!({
                "verifiedAt": iso(now_utc()),
                "source": query_adapter_kind,
                "expected": sops.len(),
                "found": found,
                "complete": found == sops.len(),
            }));
        }

        let mut read_back_evidence = None;
        let mut read_back_coerced = false;
        let mut read_back_escalated = false;
        if all_accepted && verify_read_back_configured {
            // Revalidate owner eligibility, pause/expiry state, profileRevision,
            // and store grant IMMEDIATELY before outbound read-back (after query_verify!).
            self.reload_external_files();
            let Some(rb_adapter) = check_dispatch_auth() else {
                self.pause_transfer(transfer_id, Some(&active_guard));
                return;
            };
            let (read_back_cfg, spool_limit) = {
                let node_cfg = self.node_config_cached(&node_id);
                let rb_params = node_cfg.map(|n| {
                    (
                        n.allowed_coercions,
                        n.pixel_tolerance,
                        n.geometry_tolerance_mm,
                    )
                });
                let spool = self.config.lock().unwrap().limits.receiver_spool_bytes;
                (rb_params, spool)
            };
            let (allowed_coercions, pixel_tol, geom_tol_mm) =
                read_back_cfg.unwrap_or_else(|| (Vec::new(), 1e-3, 1e-3));
            let slot_infos: Vec<(usize, String, Option<String>, Option<String>)> = {
                let st = self.state.lock().unwrap();
                let exp = st.exports.get(&export_id);
                st.transfers
                    .get(transfer_id)
                    .map(|t| {
                        t.objects
                            .iter()
                            .map(|o| {
                                let hash = exp
                                    .and_then(|e| e.slots.get(o.slot))
                                    .and_then(|s| s.sha256.clone());
                                (
                                    o.slot,
                                    o.sop_instance_uid.clone(),
                                    hash,
                                    o.adapter_local_id.clone(),
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let expected = slot_infos.len();
            let sops: Vec<String> = slot_infos
                .iter()
                .map(|(_, sop, _, _)| sop.clone())
                .collect();
            let stale_local_ids: Vec<String> = slot_infos
                .iter()
                .filter_map(|(_, _, _, lid)| lid.clone())
                .collect();

            if check_retrieve_verify_grant().is_none() {
                read_back_escalated = true;
                read_back_evidence = Some(json!({
                    "verifiedAt": iso(now_utc()),
                    "source": rb_adapter.kind_name(),
                    "expected": expected,
                    "verified": 0,
                    "complete": false,
                    "retryable": true,
                    "maxPixelDelta": 0.0,
                    "maxGeometryDeltaMm": 0.0,
                    "coercions": [],
                    "escalations": [{
                        "slot": null,
                        "sopInstanceUid": null,
                        "attribute": "ReadBackAuthorization",
                        "kind": "retrieve-not-authorized",
                        "detail": "owner grant or node configuration does not authorize retrieve for read-back verification",
                    }],
                }));
            } else {
                // Fail-closed purge of ALL local staging copies (both recorded local IDs
                // and any orphaned copies discovered by SOPInstanceUID in the gateway's
                // private Orthanc) BEFORE pulling remote copies back, so a post-crash
                // stale copy can never mask the destination's stored bytes.
                // Purge, remote read and removal form one exclusive operation.
                // Otherwise another retrieval can supply stale verification bytes.
                let receiver = rb_adapter.shared_local_store_key();
                let _exclusive = if let Some(key) = &receiver {
                    Some(self.receiver_lock(key).write_owned().await)
                } else {
                    None
                };
                let shared = receiver.as_ref().is_some_and(|key| {
                    let nodes = self.receiver_nodes(key);
                    let requested: BTreeSet<_> = sops.iter().collect();
                    self.state
                        .lock()
                        .unwrap()
                        .retrievals
                        .values()
                        .filter(|r| nodes.contains(&r.node_id))
                        .flat_map(|r| &r.inputs)
                        .flat_map(|i| &i.objects)
                        .any(|obj| requested.contains(&obj.sop_instance_uid))
                });
                let purge = if shared {
                    Err("Gateway copy is in use by another retrieval. Retry verification after it is released.".to_string())
                } else {
                    rb_adapter.purge_local_sops(&sops, &stale_local_ids).await
                };
                let mut stale_cleanup_err: Option<String> = None;
                match purge {
                    Ok(()) => {
                        let mut st = self.state.lock().unwrap();
                        if let Some(t) = st.transfers.get_mut(transfer_id) {
                            for o in &mut t.objects {
                                o.adapter_local_id = None;
                            }
                            let _ = self.persist_state(&st);
                        }
                    }
                    Err(err) => {
                        stale_cleanup_err = Some(err);
                    }
                }

                if let Some(err) = stale_cleanup_err {
                    read_back_escalated = true;
                    read_back_evidence = Some(json!({
                        "verifiedAt": iso(now_utc()),
                        "source": rb_adapter.kind_name(),
                        "expected": expected,
                        "verified": 0,
                        "complete": false,
                        "retryable": true,
                        "maxPixelDelta": 0.0,
                        "maxGeometryDeltaMm": 0.0,
                        "coercions": [],
                        "escalations": [{
                            "slot": null,
                            "sopInstanceUid": null,
                            "attribute": "LocalAdapterCopy",
                            "kind": "local-copy-cleanup-failed",
                            "detail": err,
                        }],
                    }));
                } else {
                    // Recheck authorization right before firing the remote read-back retrieve.
                    self.reload_external_files();
                    let Some(rb_adapter_live) = check_dispatch_auth() else {
                        self.pause_transfer(transfer_id, Some(&active_guard));
                        return;
                    };
                    if check_retrieve_verify_grant().is_none() {
                        self.pause_transfer(transfer_id, Some(&active_guard));
                        return;
                    }
                    if rb_adapter_live.shared_local_store_key() != receiver {
                        self.pause_transfer(transfer_id, Some(&active_guard));
                        return;
                    }
                    match rb_adapter_live
                        .read_back_instances(&study_uid, &series_uid, &sops, spool_limit, &|| {
                            self.reload_external_files();
                            !self.is_transfer_cancelled_or_paused(transfer_id)
                                && check_dispatch_auth().is_some()
                                && check_retrieve_verify_grant().is_some()
                        })
                        .await
                    {
                        Ok(remote_instances) => {
                            let rb_local_ids: Vec<String> = remote_instances
                                .iter()
                                .filter_map(|inst| inst.adapter_local_id.clone())
                                .collect();
                            if !rb_local_ids.is_empty()
                                && rb_adapter_live.delete_local(&rb_local_ids).await.is_err()
                            {
                                let mut st = self.state.lock().unwrap();
                                st.pending_cleanups.push(PendingCleanup {
                                    id: new_job_id(),
                                    owner: owner.clone(),
                                    node_id: Some(node_id.clone()),
                                    adapter_local_ids: rb_local_ids,
                                    blob_hashes: Vec::new(),
                                    estimated_bytes: 0,
                                    tombstone_keys: Vec::new(),
                                    created_at: iso(now_utc()),
                                });
                                let _ = self.persist_state(&st);
                            }
                            let mut remote_map: BTreeMap<String, Vec<u8>> = BTreeMap::new();
                            for inst in remote_instances {
                                remote_map.insert(inst.sop_instance_uid, inst.bytes);
                            }
                            let mut verified = 0usize;
                            let mut max_pixel_delta = 0.0_f64;
                            let mut max_geom_delta_mm = 0.0_f64;
                            let mut coercions = Vec::new();
                            let mut escalations = Vec::new();
                            for (slot, sop_uid, sealed_hash, _) in &slot_infos {
                                let Some(remote_bytes) = remote_map.get(sop_uid) else {
                                    escalations.push(json!({
                                        "slot": slot,
                                        "sopInstanceUid": sop_uid,
                                        "attribute": "RemoteObject",
                                        "kind": "missing-remote-instance",
                                        "detail": "delivered SOPInstanceUID was not returned by destination read-back",
                                    }));
                                    continue;
                                };
                                let sealed_bytes = match sealed_hash
                                    .as_deref()
                                    .map(|h| std::fs::read(self.blobs_dir.join(h)))
                                {
                                    Some(Ok(b)) => b,
                                    _ => {
                                        escalations.push(json!({
                                            "slot": slot,
                                            "sopInstanceUid": sop_uid,
                                            "attribute": "LocalObject",
                                            "kind": "local-blob-missing",
                                            "detail": "sealed local object could not be read for read-back comparison",
                                        }));
                                        continue;
                                    }
                                };
                                let cmp = super::dicom::compare_read_back(
                                    &sealed_bytes,
                                    remote_bytes,
                                    &allowed_coercions,
                                    pixel_tol,
                                    geom_tol_mm,
                                );
                                if cmp.max_pixel_delta > max_pixel_delta {
                                    max_pixel_delta = cmp.max_pixel_delta;
                                }
                                if cmp.max_geometry_delta_mm > max_geom_delta_mm {
                                    max_geom_delta_mm = cmp.max_geometry_delta_mm;
                                }
                                for diff in cmp.coercions {
                                    coercions.push(json!({
                                        "slot": slot,
                                        "sopInstanceUid": sop_uid,
                                        "attribute": diff.attribute,
                                        "kind": diff.kind,
                                        "detail": diff.detail,
                                    }));
                                }
                                for diff in cmp.escalations {
                                    escalations.push(json!({
                                        "slot": slot,
                                        "sopInstanceUid": sop_uid,
                                        "attribute": diff.attribute,
                                        "kind": diff.kind,
                                        "detail": diff.detail,
                                    }));
                                }
                                if cmp.verified {
                                    verified += 1;
                                }
                            }
                            read_back_coerced = !coercions.is_empty();
                            read_back_escalated = !escalations.is_empty() || verified < expected;
                            let only_missing_remote = !escalations.is_empty()
                                && escalations.iter().all(|e| {
                                    e["attribute"] == "RemoteObject"
                                        && e["kind"] == "missing-remote-instance"
                                });
                            read_back_evidence = Some(json!({
                                "verifiedAt": iso(now_utc()),
                                "source": rb_adapter_live.kind_name(),
                                "expected": expected,
                                "verified": verified,
                                "complete": verified == expected && escalations.is_empty(),
                                "retryable": only_missing_remote,
                                "maxPixelDelta": max_pixel_delta,
                                "maxGeometryDeltaMm": max_geom_delta_mm,
                                "coercions": coercions,
                                "escalations": escalations,
                            }));
                        }
                        Err(failure) if failure.code == "dispatch-stopped" => {
                            if !self.is_transfer_cancelled_not_paused(transfer_id) {
                                self.pause_transfer(transfer_id, Some(&active_guard));
                                return;
                            }
                        }
                        Err(failure) => {
                            if !failure.partial_local_ids.is_empty()
                                && rb_adapter_live
                                    .delete_local(&failure.partial_local_ids)
                                    .await
                                    .is_err()
                            {
                                let mut st = self.state.lock().unwrap();
                                st.pending_cleanups.push(PendingCleanup {
                                    id: new_job_id(),
                                    owner: owner.clone(),
                                    node_id: Some(node_id.clone()),
                                    adapter_local_ids: failure.partial_local_ids,
                                    blob_hashes: Vec::new(),
                                    estimated_bytes: 0,
                                    tombstone_keys: Vec::new(),
                                    created_at: iso(now_utc()),
                                });
                                let _ = self.persist_state(&st);
                            }
                            read_back_escalated = true;
                            read_back_evidence = Some(json!({
                                "verifiedAt": iso(now_utc()),
                                "source": rb_adapter_live.kind_name(),
                                "expected": expected,
                                "verified": 0,
                                "complete": false,
                                "retryable": true,
                                "maxPixelDelta": 0.0,
                                "maxGeometryDeltaMm": 0.0,
                                "coercions": [],
                                "escalations": [{
                                    "slot": null,
                                    "sopInstanceUid": null,
                                    "attribute": "ReadBackRetrieve",
                                    "kind": failure.code,
                                    "detail": failure.message,
                                }],
                            }));
                        }
                    }
                }
            }
        }

        let final_snap = {
            let mut st = self.state.lock().unwrap();
            let snap = if let Some(t) = st.transfers.get_mut(transfer_id) {
                if active_guard.pause_requested.load(Ordering::Acquire) {
                    t.state = TransferState::Paused;
                } else if t.state != TransferState::Paused {
                    t.state = compute_delivery_outcome(&t.objects, t.cancellation_requested);
                }
                if let Some(ev) = query_evidence {
                    t.verification.query = Some(ev);
                }
                if let Some(ev) = read_back_evidence {
                    const RB_WARN: &str = "read-back verification escalated unexpected differences";
                    if read_back_escalated {
                        if !t.warnings.iter().any(|w| w == RB_WARN) {
                            t.warnings.push(RB_WARN.to_string());
                        }
                    } else {
                        t.warnings.retain(|w| w != RB_WARN);
                    }
                    t.verification.read_back = Some(ev);
                }
                t.sequence += 1;
                Some(t.clone())
            } else {
                None
            };
            if !self.settle_transfer_locked(&mut st, snap.as_ref(), Some(&active_guard)) {
                return;
            }
            snap
        };
        if let Some(t) = final_snap {
            let details = Some(json!({ "sequence": t.sequence }));
            if read_back_coerced {
                let _ = self.write_audit_with_details(
                    &owner,
                    "delivery-readback-coercion",
                    Some(&node_id),
                    Some(transfer_id),
                    "coerced",
                    None,
                    details.clone(),
                );
            }
            if read_back_escalated {
                let _ = self.write_audit_with_details(
                    &owner,
                    "delivery-readback-escalated",
                    Some(&node_id),
                    Some(transfer_id),
                    "escalated",
                    None,
                    details.clone(),
                );
            }
            let _ = self.write_audit_with_details(
                &owner,
                "delivery-complete",
                Some(&node_id),
                Some(transfer_id),
                &format!("{:?}", t.state).to_lowercase(),
                None,
                details,
            );
        }
    }

    /// `GET /api/v1/dicom/transfers/{id}`
    pub fn get_transfer(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.reload_external_files();
        let st = self.state.lock().unwrap();
        if let Some(tomb) = st.expired_tombstones.get(&format!("transfer:{id}")) {
            if tomb.owner == owner {
                return Err(ApiError::expired("transfer has expired"));
            }
            return Err(ApiError::not_found("no such transfer"));
        }
        let t = st
            .transfers
            .get(id)
            .filter(|t| t.owner == owner)
            .ok_or_else(|| ApiError::not_found("no such transfer"))?;
        if is_expired(&t.expires_at) {
            return Err(ApiError::expired("transfer has expired"));
        }
        Ok(transfer_snapshot(t))
    }

    /// Subscribe to transfer SSE events (`GET /api/v1/dicom/transfers/{id}/events`).
    /// Checks ownership under `self.state` and subscribes before releasing it so
    /// foreign/unknown IDs never allocate channels AND terminal events are never missed.
    pub fn subscribe_transfer(
        &self,
        owner: &str,
        token: &str,
        id: &str,
    ) -> Result<(Vec<TransferEvent>, broadcast::Receiver<TransferEvent>), ApiError> {
        self.require_eligible(owner, token)?;
        self.reload_external_files();
        let (snapshot, rx) = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("transfer:{id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("transfer has expired"));
                }
                return Err(ApiError::not_found("no such transfer"));
            }
            let t = st
                .transfers
                .get(id)
                .filter(|t| t.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("transfer has expired"));
            }
            let mut ch = self.channels.lock().unwrap();
            let tx = ch
                .entry(id.to_string())
                .or_insert_with(|| broadcast::channel(64).0);
            (t.clone(), tx.subscribe())
        };
        let mut replay = vec![TransferEvent {
            name: "state",
            data: transfer_event(&snapshot),
        }];
        if snapshot.state.is_terminal_or_paused() {
            replay.push(TransferEvent {
                name: "done",
                data: transfer_event(&snapshot),
            });
        }
        Ok((replay, rx))
    }

    fn emit_transfer_state(&self, t: &TransferRecord, is_done: bool) {
        let ch = self.channels.lock().unwrap();
        if let Some(tx) = ch.get(&t.transfer_id) {
            let snap = transfer_event(t);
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
        let snap = {
            let mut st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("transfer:{id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("transfer has expired"));
                }
                return Err(ApiError::not_found("no such transfer"));
            }
            let t = st
                .transfers
                .get_mut(id)
                .filter(|t| t.owner == owner)
                .ok_or_else(|| ApiError::not_found("no such transfer"))?;
            if is_expired(&t.expires_at) {
                return Err(ApiError::expired("transfer has expired"));
            }
            let previous = t.clone();
            let mut emit_done = false;
            let mut rid_to_cancel: Option<String> = None;
            let mut need_persist = false;
            if !t.cancellation_requested {
                t.cancellation_requested = true;
                if t.state == TransferState::Queued {
                    t.state = TransferState::Cancelled;
                    emit_done = true;
                    if t.direction == TransferDirection::Retrieval {
                        rid_to_cancel = Some(t.resource_id.clone());
                    }
                }
                t.sequence += 1;
                need_persist = true;
            }
            let snap = t.clone();
            let previous_status = rid_to_cancel.and_then(|rid| {
                st.retrievals.get_mut(&rid).map(|r| {
                    let old = std::mem::replace(&mut r.status, RetrievalStatus::Cancelled);
                    (rid, old)
                })
            });
            if need_persist {
                if let Err(err) = self.persist_state(&st) {
                    st.transfers.insert(id.to_owned(), previous);
                    if let Some((rid, status)) = previous_status {
                        st.retrievals.get_mut(&rid).unwrap().status = status;
                    }
                    return Err(err);
                }
            }
            if emit_done {
                self.emit_transfer_state(&snap, true);
            }
            snap
        };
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

    /// Verifies inside `self.state` that no worker is active for `id` and that
    /// the transfer's `sequence` has not changed since `retry_transfer` first
    /// read it, so a concurrent pause or state transition cannot be bypassed.
    fn check_retry_commit_locked(
        &self,
        st: &PersistedState,
        id: &str,
        expected_seq: u64,
    ) -> Result<(), ApiError> {
        if self.active_transfers.lock().unwrap().contains_key(id) {
            return Err(ApiError::conflict(
                "transfer is already in progress; wait for it to settle before retrying",
            ));
        }
        let t = st
            .transfers
            .get(id)
            .ok_or_else(|| ApiError::not_found("no such transfer"))?;
        if t.sequence != expected_seq {
            if t.state == TransferState::Paused {
                return Err(ApiError::transfer_paused(
                    "delivery transfer is paused; operator authorization is required to resume",
                ));
            }
            return Err(ApiError::conflict(
                "transfer is already in progress; wait for it to settle before retrying",
            ));
        }
        Ok(())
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
        self.reload_external_files();

        let lock = self
            .idempotency_locks
            .for_key(owner, &format!("retry:{id}:{key}"));
        let _guard = lock.lock().await;

        let req_digest = sha256_json(&json!({ "transferId": id }));
        if let Some(existing_id) =
            self.check_idempotency(owner, &format!("retry:{id}"), key, &req_digest)?
        {
            let st = self.state.lock().unwrap();
            if let Some(t) = st.transfers.get(&existing_id) {
                if t.state == TransferState::Paused {
                    return Err(ApiError::transfer_paused(
                        "delivery transfer is paused pending operator review",
                    ));
                }
                return Ok(transfer_snapshot(t));
            }
        }

        let (direction, node_id, resource_id, state, expected_rev, expected_seq) = {
            let st = self.state.lock().unwrap();
            if let Some(tomb) = st.expired_tombstones.get(&format!("transfer:{id}")) {
                if tomb.owner == owner {
                    return Err(ApiError::expired("transfer has expired"));
                }
                return Err(ApiError::not_found("no such transfer"));
            }
            let t = st
                .transfers
                .get(id)
                .filter(|t| t.owner == owner)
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
                t.sequence,
            )
        };

        if state.is_active() || self.active_transfers.lock().unwrap().contains_key(id) {
            return Err(ApiError::conflict(
                "transfer is already in progress; wait for it to settle before retrying",
            ));
        }

        match direction {
            TransferDirection::Retrieval => {
                if !matches!(state, TransferState::Failed | TransferState::Cancelled) {
                    let st = self.state.lock().unwrap();
                    let t = st
                        .transfers
                        .get(id)
                        .ok_or_else(|| ApiError::not_found("no such transfer"))?;
                    return Ok(transfer_snapshot(t));
                }
                let (grant, node) =
                    self.require_grant_cached(owner, &node_id, PacsOperation::Retrieve, None)?;
                if node.profile_revision != expected_rev {
                    return Err(ApiError::profile_changed(
                        "node profileRevision changed; start a fresh search",
                    ));
                }
                let (study_uid, pat_id, mods, expected_series) = {
                    let st = self.state.lock().unwrap();
                    let r = st
                        .retrievals
                        .get(&resource_id)
                        .ok_or_else(|| ApiError::not_found("no such retrieval"))?;
                    (
                        r.study_instance_uid.clone(),
                        r.patient_id.clone(),
                        r.modalities(),
                        r.inputs
                            .iter()
                            .map(|i| {
                                (
                                    i.series_instance_uid.clone(),
                                    i.expected_sop_instance_uids.clone(),
                                )
                            })
                            .collect::<Vec<(String, Vec<String>)>>(),
                    )
                };
                if !grant
                    .study_scope
                    .allows_identity(&pat_id, &study_uid, &mods)
                {
                    return Err(ApiError::forbidden(
                        "study is no longer permitted by current grant scope",
                    ));
                }
                let adapter = self
                    .adapter(&node_id)
                    .ok_or_else(|| ApiError::runner_unavailable("PACS adapter unavailable"))?;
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
                    self.check_retry_commit_locked(&st, id, expected_seq)?;
                    if !st.retrievals.contains_key(&resource_id) {
                        return Err(ApiError::not_found("no such retrieval"));
                    }
                    let prev_retrieval = st.retrievals.get(&resource_id).cloned();
                    let prev_transfer = st.transfers.get(id).cloned();
                    if let Some(r) = st.retrievals.get_mut(&resource_id) {
                        r.status = RetrievalStatus::Queued;
                        r.error = None;
                    }
                    let t = st
                        .transfers
                        .get_mut(id)
                        .ok_or_else(|| ApiError::not_found("no such transfer"))?;
                    t.state = TransferState::Queued;
                    t.cancellation_requested = false;
                    t.error = None;
                    t.sequence += 1;
                    let expires = t.expires_at.clone();
                    let snap = transfer_snapshot(t);
                    let route = format!("retry:{id}");
                    Self::save_idempotency(&mut st, owner, &route, key, &req_digest, id, &expires);
                    if let Err(err) = self.persist_state(&st) {
                        if let Some(prev) = prev_retrieval {
                            st.retrievals.insert(resource_id.clone(), prev);
                        }
                        if let Some(prev) = prev_transfer {
                            st.transfers.insert(id.to_string(), prev);
                        }
                        st.idempotency.remove(&format!("{owner}:{route}:{key}"));
                        return Err(err);
                    }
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
                let (exp_family, exp_dest_id, exp_ref_seg, pat_id, study_uid, mods) = {
                    let st = self.state.lock().unwrap();
                    let e = st
                        .exports
                        .get(&resource_id)
                        .ok_or_else(|| ApiError::not_found("parent export missing"))?;
                    let r = st
                        .retrievals
                        .get(&e.retrieval_id)
                        .ok_or_else(|| ApiError::not_found("parent retrieval missing"))?;
                    (
                        e.family.clone(),
                        e.destination_identity.clone(),
                        e.referenced_seg.clone(),
                        r.patient_id.clone(),
                        r.study_instance_uid.clone(),
                        r.modalities(),
                    )
                };
                let (grant, node) = self.require_grant_cached(
                    owner,
                    &node_id,
                    PacsOperation::Store,
                    Some(&exp_family),
                )?;
                if !grant
                    .study_scope
                    .allows_identity(&pat_id, &study_uid, &mods)
                {
                    return Err(ApiError::forbidden(
                        "destination grant no longer authorizes this study",
                    ));
                }
                if node.profile_revision != expected_rev
                    || node.destination_identity != exp_dest_id
                    || exp_ref_seg.as_ref().is_some_and(|s| {
                        !s.destination_identity.is_empty()
                            && s.destination_identity != node.destination_identity
                    })
                {
                    self.pause_transfer(id, None);
                    return Err(ApiError::transfer_paused(
                        "destination profileRevision or destinationIdentity changed; delivery paused pending operator review",
                    ));
                }
                let snap = {
                    let mut st = self.state.lock().unwrap();
                    self.check_retry_commit_locked(&st, id, expected_seq)?;
                    let prev_transfer = st.transfers.get(id).cloned();
                    let t = st
                        .transfers
                        .get_mut(id)
                        .ok_or_else(|| ApiError::not_found("no such transfer"))?;
                    if t.objects.iter().any(|o| {
                        o.status == SlotTransferStatus::Unknown
                            || (o.status == SlotTransferStatus::Unsent
                                && o.dispatch_intent_persisted)
                    }) {
                        return Err(ApiError::conflict(
                            "cannot retry delivery while any slot has an unknown or unresolved dispatch outcome; operator reconciliation required",
                        ));
                    }
                    if t.state == TransferState::Accepted {
                        let rb_retryable = t
                            .verification
                            .read_back
                            .as_ref()
                            .and_then(|v| v.get("retryable"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let needs_read_back = node
                            .verification
                            .contains(&super::config::VerificationMethod::ReadBack)
                            && (t.verification.read_back.is_none() || rb_retryable);
                        if !needs_read_back {
                            return Ok(transfer_snapshot(t));
                        }
                    }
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
                    let route = format!("retry:{id}");
                    Self::save_idempotency(&mut st, owner, &route, key, &req_digest, id, &expires);
                    if let Err(err) = self.persist_state(&st) {
                        if let Some(prev) = prev_transfer {
                            st.transfers.insert(id.to_string(), prev);
                        }
                        st.idempotency.remove(&format!("{owner}:{route}:{key}"));
                        return Err(err);
                    }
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
        self.purge_search_record(owner, id, false, false)?;
        self.write_audit(owner, "delete-search", None, Some(id), "deleted", None)?;
        Ok(json!({ "status": "deleting" }))
    }

    fn purge_search_record(
        &self,
        owner: &str,
        id: &str,
        ignore_missing: bool,
        from_expiry: bool,
    ) -> Result<(), ApiError> {
        let mut st = self.state.lock().unwrap();
        let Some(rec) = st.searches.get(id).filter(|s| s.owner == owner).cloned() else {
            if ignore_missing {
                return Ok(());
            }
            return Err(ApiError::not_found("no such search"));
        };
        // Remove record completely (zero PHI left in state.json).
        st.searches.remove(id);
        st.idempotency.retain(|_, b| b.resource_id != id);
        if from_expiry {
            st.expired_tombstones
                .remove(&format!("search:{}", rec.search_id));
        }
        self.persist_state(&st)
    }

    /// `DELETE /api/v1/dicom/retrievals/{id}`
    pub fn delete_retrieval(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.purge_retrieval_record(owner, id, false, false)?;
        let _ = self.work_tx.send(WorkItem::Cleanup);
        self.write_audit(owner, "delete-retrieval", None, Some(id), "deleting", None)?;
        Ok(json!({ "status": "deleting" }))
    }

    fn purge_retrieval_record(
        &self,
        owner: &str,
        id: &str,
        ignore_missing: bool,
        from_expiry: bool,
    ) -> Result<(), ApiError> {
        let dependent_exports: Vec<String> = {
            let st = self.state.lock().unwrap();
            st.exports
                .values()
                .filter(|e| e.retrieval_id == id && e.owner == owner)
                .map(|e| e.export_id.clone())
                .collect()
        };
        for exp_id in dependent_exports {
            self.purge_export_record(owner, &exp_id, true, from_expiry)?;
        }
        let mut st = self.state.lock().unwrap();
        let Some(ret) = st.retrievals.get(id).filter(|r| r.owner == owner).cloned() else {
            if ignore_missing {
                return Ok(());
            }
            return Err(ApiError::not_found("no such retrieval"));
        };
        let mut local_ids = Vec::new();
        let mut blob_hashes = Vec::new();
        let mut estimated_bytes = 0u64;
        for inp in &ret.inputs {
            for obj in &inp.objects {
                if let Some(lid) = &obj.adapter_local_id {
                    local_ids.push(lid.clone());
                    estimated_bytes = estimated_bytes.saturating_add(obj.bytes);
                }
                blob_hashes.push(obj.sha256.clone());
                estimated_bytes = estimated_bytes.saturating_add(obj.bytes);
            }
        }
        // Scrub full record & transfer from state.json immediately (zero PHI retained!).
        st.retrievals.remove(id);
        st.transfers.remove(&ret.transfer_id);
        st.idempotency
            .retain(|_, b| b.resource_id != id && b.resource_id != ret.transfer_id);

        let mut tombstone_keys = Vec::new();
        if from_expiry && (!local_ids.is_empty() || !blob_hashes.is_empty()) {
            let rk = format!("retrieval:{id}");
            let tk = format!("transfer:{}", ret.transfer_id);
            st.expired_tombstones.insert(
                rk.clone(),
                ExpiredTombstone {
                    owner: owner.to_string(),
                },
            );
            st.expired_tombstones.insert(
                tk.clone(),
                ExpiredTombstone {
                    owner: owner.to_string(),
                },
            );
            tombstone_keys.push(rk);
            tombstone_keys.push(tk);
        }

        st.pending_cleanups.push(PendingCleanup {
            id: new_job_id(),
            owner: owner.to_string(),
            node_id: Some(ret.node_id),
            adapter_local_ids: local_ids,
            blob_hashes,
            estimated_bytes,
            tombstone_keys,
            created_at: iso(now_utc()),
        });
        self.channels.lock().unwrap().remove(&ret.transfer_id);
        self.persist_state(&st)
    }

    /// `DELETE /api/v1/dicom/exports/{id}`
    pub fn delete_export(&self, owner: &str, token: &str, id: &str) -> Result<Value, ApiError> {
        self.require_eligible(owner, token)?;
        self.purge_export_record(owner, id, false, false)?;
        let _ = self.work_tx.send(WorkItem::Cleanup);
        self.write_audit(owner, "delete-export", None, Some(id), "deleting", None)?;
        Ok(json!({ "status": "deleting" }))
    }

    fn purge_export_record(
        &self,
        owner: &str,
        id: &str,
        ignore_missing: bool,
        from_expiry: bool,
    ) -> Result<(), ApiError> {
        let mut st = self.state.lock().unwrap();
        let Some(exp) = st.exports.get(id).filter(|e| e.owner == owner).cloned() else {
            if ignore_missing {
                return Ok(());
            }
            return Err(ApiError::not_found("no such export"));
        };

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
                    let has_accepted = t.objects.iter().any(|o| {
                        matches!(
                            o.status,
                            SlotTransferStatus::Accepted | SlotTransferStatus::AcceptedWithWarning
                        )
                    });
                    let has_incomplete = t.objects.iter().any(|o| {
                        matches!(
                            o.status,
                            SlotTransferStatus::Unsent
                                | SlotTransferStatus::Rejected
                                | SlotTransferStatus::Unknown
                        )
                    });
                    let unresolved = matches!(
                        t.state,
                        TransferState::Unknown
                            | TransferState::Partial
                            | TransferState::Paused
                            | TransferState::Sending
                            | TransferState::Reconciling
                    ) || (has_accepted && has_incomplete);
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
                        transfer_id: Some(t.transfer_id.clone()),
                        viewer_confirmation: t.verification.viewer.clone(),
                    };
                    let mut prot = self.protected.lock().unwrap();
                    prot.push(rec);
                    self.persist_protected(&prot)?;
                }
            }
        }

        let blob_hashes: Vec<String> = exp.slots.iter().filter_map(|s| s.sha256.clone()).collect();
        let estimated_bytes: u64 = exp.slots.iter().map(|s| s.bytes).sum();

        st.exports.remove(id);
        let mut tombstone_keys = Vec::new();
        if let Some(tid) = &exp.transfer_id {
            st.transfers.remove(tid);
            st.idempotency.retain(|_, b| b.resource_id != *tid);
            if from_expiry && (!adapter_local_ids.is_empty() || !blob_hashes.is_empty()) {
                let tk = format!("transfer:{tid}");
                st.expired_tombstones.insert(
                    tk.clone(),
                    ExpiredTombstone {
                        owner: owner.to_string(),
                    },
                );
                tombstone_keys.push(tk);
            }
        }
        st.idempotency.retain(|_, b| b.resource_id != id);
        if from_expiry && (!adapter_local_ids.is_empty() || !blob_hashes.is_empty()) {
            let ek = format!("export:{id}");
            st.expired_tombstones.insert(
                ek.clone(),
                ExpiredTombstone {
                    owner: owner.to_string(),
                },
            );
            tombstone_keys.push(ek);
        }

        st.pending_cleanups.push(PendingCleanup {
            id: new_job_id(),
            owner: owner.to_string(),
            node_id: Some(exp.node_id),
            adapter_local_ids,
            blob_hashes,
            estimated_bytes,
            tombstone_keys,
            created_at: iso(now_utc()),
        });
        if let Some(tid) = &exp.transfer_id {
            self.channels.lock().unwrap().remove(tid);
        }
        self.persist_state(&st)
    }

    /// Runs scheduled expiry sweep and unsolicited quarantine across configured stores.
    pub async fn sweep_expired(&self) {
        let (exp_searches, exp_retrievals, exp_exports) = {
            let st = self.state.lock().unwrap();
            (
                st.searches
                    .values()
                    .filter(|s| is_expired(&s.expires_at))
                    .map(|s| (s.owner.clone(), s.search_id.clone()))
                    .collect::<Vec<_>>(),
                st.retrievals
                    .values()
                    .filter(|r| is_expired(&r.expires_at))
                    .map(|r| (r.owner.clone(), r.retrieval_id.clone()))
                    .collect::<Vec<_>>(),
                st.exports
                    .values()
                    .filter(|e| is_expired(&e.expires_at))
                    .map(|e| (e.owner.clone(), e.export_id.clone()))
                    .collect::<Vec<_>>(),
            )
        };
        for (owner, id) in exp_exports {
            let _ = self.purge_export_record(&owner, &id, true, true);
        }
        for (owner, id) in exp_retrievals {
            let _ = self.purge_retrieval_record(&owner, &id, true, true);
        }
        for (owner, id) in exp_searches {
            let _ = self.purge_search_record(&owner, &id, true, true);
        }
        {
            let mut st = self.state.lock().unwrap();
            let before = st.idempotency.len();
            st.idempotency.retain(|_, v| !is_expired(&v.expires_at));
            if st.idempotency.len() != before {
                let _ = self.persist_state(&st);
            }
        }
        // Quarantine unsolicited C-STOREs across all distinct Orthanc stores.
        let node_ids: Vec<String> = self.adapters.lock().unwrap().keys().cloned().collect();
        let mut seen_stores = BTreeSet::new();
        for node_id in node_ids {
            if let Some(NodeAdapter::Orthanc(adapter)) = self.adapter(&node_id) {
                let _ = tokio::time::timeout(Duration::from_secs(3), adapter.reap_jobs()).await;
            }
            if let Some(key) = self
                .adapter(&node_id)
                .and_then(|a| a.shared_local_store_key())
            {
                if seen_stores.insert(key) {
                    self.quarantine_unsolicited_for_node(&node_id, None).await;
                }
            }
        }
    }

    /// Serialized, two-phase crash-safe ref-counted cleanup across both local
    /// blobs and private adapter stores.
    ///
    /// Phase 1 persists decremented refcounts and inserts zero-ref hashes into
    /// `pending_unlinks`. Phase 2 unlinks files while holding `self.state` so
    /// `store_blob` can never race with `remove_file`, and retains any failed
    /// unlink in `pending_unlinks` until physical deletion succeeds.
    pub async fn run_cleanups(&self) {
        let _cleanup_guard = self.cleanup_lock.lock().await;
        let items = {
            let st = self.state.lock().unwrap();
            st.pending_cleanups.clone()
        };
        let mut completed = 0usize;
        for item in items {
            if let (Some(node_id), false) = (&item.node_id, item.adapter_local_ids.is_empty()) {
                if let Some(adapter) = self.adapter(node_id) {
                    let mut ids = item.adapter_local_ids.clone();
                    let _exclusive = if let Some(key) = adapter.shared_local_store_key() {
                        let lock = self.receiver_lock(&key).write_owned().await;
                        let nodes = self.receiver_nodes(&key);
                        let st = self.state.lock().unwrap();
                        let live: BTreeSet<_> = st
                            .retrievals
                            .values()
                            .filter(|r| nodes.contains(&r.node_id))
                            .flat_map(|r| &r.inputs)
                            .flat_map(|i| &i.objects)
                            .filter_map(|o| o.adapter_local_id.as_ref())
                            .collect();
                        ids.retain(|id| !live.contains(id));
                        Some(lock)
                    } else {
                        None
                    };
                    if !ids.is_empty() && adapter.delete_local(&ids).await.is_err() {
                        continue;
                    }
                }
            }
            let mut st = self.state.lock().unwrap();
            let Some(pos) = st.pending_cleanups.iter().position(|c| c.id == item.id) else {
                continue;
            };
            st.pending_cleanups.remove(pos);
            for hash in &item.blob_hashes {
                if let Some(count) = st.blob_refs.get_mut(hash) {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        st.blob_refs.remove(hash);
                        st.pending_unlinks.insert(hash.clone());
                    }
                }
            }
            for key in &item.tombstone_keys {
                st.expired_tombstones.remove(key);
            }
            if self.persist_state(&st).is_err() {
                continue;
            }
            completed += 1;
        }
        // Phase 2: physically unlink pending zero-ref blobs while coordinated
        // with `store_blob` under `self.state` lock; keep durable obligation on error!
        let unlinked = {
            let mut st = self.state.lock().unwrap();
            let candidates: Vec<String> = st.pending_unlinks.iter().cloned().collect();
            let mut changed = false;
            let mut count = 0usize;
            for hash in candidates {
                if st.blob_refs.contains_key(&hash) {
                    st.pending_unlinks.remove(&hash);
                    changed = true;
                    continue;
                }
                match fs::remove_file(self.blobs_dir.join(&hash)) {
                    Ok(()) => {
                        st.pending_unlinks.remove(&hash);
                        changed = true;
                        count += 1;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        st.pending_unlinks.remove(&hash);
                        changed = true;
                    }
                    Err(_) => {
                        // Keep in `pending_unlinks` so next cleanup/startup retries!
                    }
                }
            }
            if changed {
                let _ = self.persist_state(&st);
            }
            count
        };
        if completed > 0 || unlinked > 0 {
            let _ = self.write_audit(
                "gateway",
                "cleanup-confirmed",
                None,
                None,
                &format!("purged:{completed};unlinked:{unlinked}"),
                None,
            );
        }
    }

    pub fn protected_deliveries(&self) -> Vec<ProtectedDeliveryRecord> {
        self.protected.lock().unwrap().clone()
    }

    pub fn audit_path(&self) -> &Path {
        &self.audit_path
    }
}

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
        "createdAt": exp.created_at,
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
        "createdAt": exp.created_at,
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

fn transfer_event(t: &TransferRecord) -> Value {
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
        "state": t.state,
        "sequence": t.sequence,
        "cancellationRequested": t.cancellation_requested,
        "counts": {
            "total": t.objects.len(),
            "unsent": unsent,
            "accepted": accepted,
            "acceptedWithWarning": accepted_with_warning,
            "rejected": rejected,
            "unknown": unknown,
        },
    })
}

fn transfer_snapshot(t: &TransferRecord) -> Value {
    let mut snapshot = transfer_event(t);
    let mut details = json!({
        "resourceId": t.resource_id,
        "nodeId": t.node_id,
        "profileRevision": t.profile_revision,
        "expiresAt": t.expires_at,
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
    });
    snapshot
        .as_object_mut()
        .unwrap()
        .append(details.as_object_mut().unwrap());
    snapshot
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settle_only_releases_the_calling_workers_active_guard() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Arc::new(
            Sessions::load(
                dir.path(),
                crate::auth::SessionPolicy {
                    single_owner: false,
                    idle: Duration::from_secs(3600),
                },
            )
            .unwrap(),
        );
        let config = PacsConfig {
            limits: crate::pacs::config::PacsLimits {
                owner_bytes: 1024,
                installation_bytes: 2048,
                max_instances: 8,
                retention_seconds: 3600,
                search_seconds: 300,
                max_search_results: 10,
                receiver_spool_bytes: 2048,
            },
            audit: crate::pacs::config::AuditPolicy {
                enabled: true,
                retention_days: 30,
                include_protected_identifiers: false,
            },
            cleanup: crate::pacs::config::CleanupPolicy {
                enabled: true,
                duplicate_prevention_seconds: 3600,
                allow_protected_delivery_records: true,
            },
            nodes: vec![],
        };
        let store = PacsStore::open_offline(dir.path(), config, None, sessions).unwrap();

        let guard1 = store.try_acquire_active("t1").expect("first guard");
        // An external pause (e.g. from retry_transfer) holds no guard and must
        // keep an active worker's guard intact.
        store.pause_transfer("t1", None);
        assert!(
            store.try_acquire_active("t1").is_none(),
            "external pause_transfer(None) must not release an active worker's guard"
        );

        // Settling with guard1 releases guard1 so a retry worker can acquire guard2.
        store.pause_transfer("t1", Some(&guard1));
        let guard2 = store
            .try_acquire_active("t1")
            .expect("second guard after guard1 settled");

        // Dropping or releasing the stale guard1 must not remove guard2.
        guard1.release();
        drop(guard1);
        assert!(
            store.try_acquire_active("t1").is_none(),
            "dropping stale guard1 must not release guard2"
        );

        drop(guard2);
        assert!(store.try_acquire_active("t1").is_some());
    }

    #[tokio::test]
    async fn dispatch_intent_persist_failure_reverts_pauses_and_leaves_state_intact() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Arc::new(
            Sessions::load(
                dir.path(),
                crate::auth::SessionPolicy {
                    single_owner: false,
                    idle: Duration::from_secs(3600),
                },
            )
            .unwrap(),
        );
        let (_token, owner) = sessions.pair().unwrap();
        let config = PacsConfig {
            limits: crate::pacs::config::PacsLimits {
                owner_bytes: 64 * 1024,
                installation_bytes: 128 * 1024,
                max_instances: 8,
                retention_seconds: 3600,
                search_seconds: 300,
                max_search_results: 10,
                receiver_spool_bytes: 128 * 1024,
            },
            audit: crate::pacs::config::AuditPolicy {
                enabled: true,
                retention_days: 30,
                include_protected_identifiers: false,
            },
            cleanup: crate::pacs::config::CleanupPolicy {
                enabled: true,
                duplicate_prevention_seconds: 3600,
                allow_protected_delivery_records: true,
            },
            nodes: vec![crate::pacs::config::PacsNodeConfig {
                id: "lab".into(),
                profile_revision: "r1".into(),
                destination_identity: "orthanc-lab-1".into(),
                destination_product: None,
                viewer_product: None,
                operations: vec![
                    PacsOperation::Search,
                    PacsOperation::Retrieve,
                    PacsOperation::Store,
                ],
                output_families: vec!["derivedMR".into()],
                verification: Vec::new(),
                accepted_sop_classes: vec![crate::pacs::dicom::SOP_MR_IMAGE_STORAGE.into()],
                accepted_transfer_syntaxes: vec![crate::pacs::dicom::TS_EXPLICIT_VR_LE.into()],
                duplicate_policy: "reject".into(),
                coercion_policy: "none".into(),
                allowed_coercions: Vec::new(),
                pixel_tolerance: 1e-3,
                geometry_tolerance_mm: 1e-3,
                adapter: crate::pacs::config::AdapterConfig::Memory {
                    name: Some("lab".into()),
                },
            }],
        };
        let store =
            PacsStore::open_offline(dir.path(), config.clone(), None, sessions.clone()).unwrap();
        store
            .grant_owner(OwnerGrant {
                owner: owner.clone(),
                principal: "dr-test".into(),
                node_id: "lab".into(),
                operations: vec![
                    PacsOperation::Search,
                    PacsOperation::Retrieve,
                    PacsOperation::Store,
                ],
                output_families: vec!["derivedMR".into()],
                study_scope: StudyScope {
                    allow_all_studies: true,
                    patient_ids: Vec::new(),
                    study_instance_uids: Vec::new(),
                    modalities: Vec::new(),
                },
                granted_at: iso(now_utc()),
                granted_by: "op".into(),
            })
            .unwrap();

        let blob = b"fake-dicom-payload";
        let hash = sha256_bytes(blob);
        fs::write(store.blobs_dir.join(&hash), blob).unwrap();
        let now = iso(now_utc());
        let later = iso(now_utc() + chrono::Duration::hours(1));
        {
            let mut st = store.state.lock().unwrap();
            st.retrievals.insert(
                "ret-1".into(),
                RetrievalRecord {
                    retrieval_id: "ret-1".into(),
                    transfer_id: "tr-ret".into(),
                    owner: owner.clone(),
                    principal: "dr-test".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    destination_identity: "orthanc-lab-1".into(),
                    patient_id: "PAT1".into(),
                    issuer_of_patient_id: String::new(),
                    study_instance_uid: "1.2.3".into(),
                    original_attributes: OriginalAttributes::default(),
                    identity_established: true,
                    status: RetrievalStatus::Ready,
                    created_at: now.clone(),
                    expires_at: later.clone(),
                    inputs: Vec::new(),
                    manifest_digest: Some("d".into()),
                    error: None,
                },
            );
            st.exports.insert(
                "exp-1".into(),
                ExportRecord {
                    export_id: "exp-1".into(),
                    retrieval_id: "ret-1".into(),
                    owner: owner.clone(),
                    principal: "dr-test".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    destination_identity: "orthanc-lab-1".into(),
                    family: "derivedMR".into(),
                    method: json!({}),
                    result_digest: "res".into(),
                    mapping: json!({}),
                    referenced_seg: None,
                    natural_key_digest: "nk".into(),
                    source_inventory_digest: "si".into(),
                    request_key_digest: "rk".into(),
                    series_instance_uid: "1.2.3.1".into(),
                    status: ExportStatus::Sealed,
                    slots: vec![ExportSlotRecord {
                        slot: 0,
                        sop_instance_uid: "1.2.3.1.1".into(),
                        sha256: Some(hash),
                        bytes: blob.len() as u64,
                        sop_class_uid: Some(crate::pacs::dicom::SOP_MR_IMAGE_STORAGE.into()),
                        transfer_syntax_uid: Some(crate::pacs::dicom::TS_EXPLICIT_VR_LE.into()),
                        source_image_sop_uids: Vec::new(),
                        segment_numbers: Vec::new(),
                    }],
                    manifest_digest: Some("m".into()),
                    transfer_id: Some("tr-1".into()),
                    created_at: now.clone(),
                    expires_at: later.clone(),
                },
            );
            st.transfers.insert(
                "tr-1".into(),
                TransferRecord {
                    transfer_id: "tr-1".into(),
                    owner: owner.clone(),
                    principal: "dr-test".into(),
                    direction: TransferDirection::Delivery,
                    resource_id: "exp-1".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    state: TransferState::Queued,
                    sequence: 1,
                    created_at: now,
                    expires_at: later,
                    cancellation_requested: false,
                    objects: vec![TransferObjectRecord {
                        slot: 0,
                        sop_instance_uid: "1.2.3.1.1".into(),
                        status: SlotTransferStatus::Unsent,
                        dispatch_intent_persisted: false,
                        adapter_operation_id: None,
                        adapter_local_id: None,
                        warning: None,
                        error: None,
                    }],
                    aggregate_receipt: None,
                    verification: VerificationRecord::default(),
                    warnings: Vec::new(),
                    error: None,
                    revision_authorizations: Vec::new(),
                    operator_authorized_resume: false,
                },
            );
            store.persist_state(&st).unwrap();
        }

        // Provoke durable::write failure cleanly (works even as root) by placing
        // a directory at state.pending.
        let pending = dir.path().join("pacs/state.pending");
        fs::create_dir_all(&pending).unwrap();

        // Neither a repeat cancellation nor a GET can acknowledge an unsaved change.
        for _ in 0..2 {
            assert!(store.cancel_transfer(&owner, &_token, "tr-1").is_err());
        }
        assert!(store
            .record_slot_evidence("tr-1", 0, SlotTransferStatus::Accepted, "op", "test")
            .is_err());
        let before = store.get_transfer(&owner, &_token, "tr-1").unwrap();
        assert_eq!(before["state"], "queued");
        assert_eq!(before["sequence"], 1);
        assert_eq!(before["cancellationRequested"], false);
        assert_eq!(before["counts"]["accepted"], 0);
        store.run_delivery("tr-1").await;

        {
            let st = store.state.lock().unwrap();
            let t = st.transfers.get("tr-1").unwrap();
            assert_eq!(
                t.state,
                TransferState::Paused,
                "failed dispatch-intent save must pause the transfer instead of leaving it sending"
            );
            assert_eq!(t.objects[0].status, SlotTransferStatus::Unsent);
            assert!(
                !t.objects[0].dispatch_intent_persisted,
                "dispatch_intent_persisted must be reverted in memory when save fails"
            );
        }
        assert!(
            store.try_acquire_active("tr-1").is_some(),
            "active guard must be released when pausing on save failure"
        );
        let mem = store.memory_backend("lab").unwrap();
        assert!(
            !mem.remote_contains("1.2.3.1.1"),
            "slot must not be sent when persisting dispatch intent fails"
        );

        // Removing the obstacle and reopening from disk shows state.json stayed
        // intact (never half-written) with slot 0 unsent and not persisted as dispatched.
        fs::remove_dir(&pending).unwrap();
        let reopened = PacsStore::open_offline(dir.path(), config, None, sessions).unwrap();
        let st = reopened.state.lock().unwrap();
        let t = st.transfers.get("tr-1").unwrap();
        assert_eq!(t.objects[0].status, SlotTransferStatus::Unsent);
        assert!(!t.objects[0].dispatch_intent_persisted);
    }

    #[test]
    fn retry_commit_rejects_paused_bypass_and_sequence_drift() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Arc::new(
            Sessions::load(
                dir.path(),
                crate::auth::SessionPolicy {
                    single_owner: false,
                    idle: Duration::from_secs(3600),
                },
            )
            .unwrap(),
        );
        let config = PacsConfig {
            limits: crate::pacs::config::PacsLimits {
                owner_bytes: 64 * 1024,
                installation_bytes: 128 * 1024,
                max_instances: 8,
                retention_seconds: 3600,
                search_seconds: 300,
                max_search_results: 10,
                receiver_spool_bytes: 128 * 1024,
            },
            audit: crate::pacs::config::AuditPolicy {
                enabled: true,
                retention_days: 30,
                include_protected_identifiers: false,
            },
            cleanup: crate::pacs::config::CleanupPolicy {
                enabled: true,
                duplicate_prevention_seconds: 3600,
                allow_protected_delivery_records: true,
            },
            nodes: Vec::new(),
        };
        let store = PacsStore::open_offline(dir.path(), config, None, sessions).unwrap();
        let now = iso(now_utc());
        let later = iso(now_utc() + chrono::Duration::hours(1));
        {
            let mut st = store.state.lock().unwrap();
            st.transfers.insert(
                "tr-del".into(),
                TransferRecord {
                    transfer_id: "tr-del".into(),
                    owner: "owner".into(),
                    principal: "dr".into(),
                    direction: TransferDirection::Delivery,
                    resource_id: "exp-1".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    state: TransferState::Partial,
                    sequence: 3,
                    created_at: now.clone(),
                    expires_at: later.clone(),
                    cancellation_requested: false,
                    objects: Vec::new(),
                    aggregate_receipt: None,
                    verification: VerificationRecord::default(),
                    warnings: Vec::new(),
                    error: None,
                    revision_authorizations: Vec::new(),
                    operator_authorized_resume: false,
                },
            );
            st.transfers.insert(
                "tr-ret".into(),
                TransferRecord {
                    transfer_id: "tr-ret".into(),
                    owner: "owner".into(),
                    principal: "dr".into(),
                    direction: TransferDirection::Retrieval,
                    resource_id: "ret-1".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    state: TransferState::Failed,
                    sequence: 2,
                    created_at: now,
                    expires_at: later,
                    cancellation_requested: false,
                    objects: Vec::new(),
                    aggregate_receipt: None,
                    verification: VerificationRecord::default(),
                    warnings: Vec::new(),
                    error: None,
                    revision_authorizations: Vec::new(),
                    operator_authorized_resume: false,
                },
            );
        }

        // Delivery was read as Partial at sequence 3, then moved to Paused (sequence 4).
        store.pause_transfer("tr-del", None);
        {
            let st = store.state.lock().unwrap();
            let err = store
                .check_retry_commit_locked(&st, "tr-del", 3)
                .unwrap_err();
            assert_eq!(err.code, "transfer-paused");
            assert_eq!(st.transfers["tr-del"].state, TransferState::Paused);
        }

        // Retrieval was read as Failed at sequence 2, then moved to Ready (sequence 3).
        {
            let mut st = store.state.lock().unwrap();
            let t = st.transfers.get_mut("tr-ret").unwrap();
            t.state = TransferState::Ready;
            t.sequence += 1;
            let err = store
                .check_retry_commit_locked(&st, "tr-ret", 2)
                .unwrap_err();
            assert_eq!(err.code, "conflict");
            assert_eq!(st.transfers["tr-ret"].state, TransferState::Ready);
        }
    }

    #[tokio::test]
    async fn retry_persist_failure_rolls_back_state_and_allows_subsequent_retry() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Arc::new(
            Sessions::load(
                dir.path(),
                crate::auth::SessionPolicy {
                    single_owner: false,
                    idle: Duration::from_secs(3600),
                },
            )
            .unwrap(),
        );
        let (token, owner) = sessions.pair().unwrap();
        let config = PacsConfig {
            limits: crate::pacs::config::PacsLimits {
                owner_bytes: 64 * 1024,
                installation_bytes: 128 * 1024,
                max_instances: 8,
                retention_seconds: 3600,
                search_seconds: 300,
                max_search_results: 10,
                receiver_spool_bytes: 128 * 1024,
            },
            audit: crate::pacs::config::AuditPolicy {
                enabled: true,
                retention_days: 30,
                include_protected_identifiers: false,
            },
            cleanup: crate::pacs::config::CleanupPolicy {
                enabled: true,
                duplicate_prevention_seconds: 3600,
                allow_protected_delivery_records: true,
            },
            nodes: vec![crate::pacs::config::PacsNodeConfig {
                id: "lab".into(),
                profile_revision: "r1".into(),
                destination_identity: "orthanc-lab-1".into(),
                destination_product: None,
                viewer_product: None,
                operations: vec![
                    PacsOperation::Search,
                    PacsOperation::Retrieve,
                    PacsOperation::Store,
                ],
                output_families: vec!["derivedMR".into()],
                verification: Vec::new(),
                accepted_sop_classes: vec![crate::pacs::dicom::SOP_MR_IMAGE_STORAGE.into()],
                accepted_transfer_syntaxes: vec![crate::pacs::dicom::TS_EXPLICIT_VR_LE.into()],
                duplicate_policy: "reject".into(),
                coercion_policy: "none".into(),
                allowed_coercions: Vec::new(),
                pixel_tolerance: 1e-3,
                geometry_tolerance_mm: 1e-3,
                adapter: crate::pacs::config::AdapterConfig::Memory {
                    name: Some("lab".into()),
                },
            }],
        };
        let store = PacsStore::open_offline(dir.path(), config, None, sessions).unwrap();
        store
            .grant_owner(OwnerGrant {
                owner: owner.clone(),
                principal: "dr-test".into(),
                node_id: "lab".into(),
                operations: vec![
                    PacsOperation::Search,
                    PacsOperation::Retrieve,
                    PacsOperation::Store,
                ],
                output_families: vec!["derivedMR".into()],
                study_scope: StudyScope {
                    allow_all_studies: true,
                    patient_ids: Vec::new(),
                    study_instance_uids: Vec::new(),
                    modalities: Vec::new(),
                },
                granted_at: iso(now_utc()),
                granted_by: "op".into(),
            })
            .unwrap();

        let now = iso(now_utc());
        let later = iso(now_utc() + chrono::Duration::hours(1));
        {
            let mut st = store.state.lock().unwrap();
            st.retrievals.insert(
                "ret-1".into(),
                RetrievalRecord {
                    retrieval_id: "ret-1".into(),
                    transfer_id: "tr-ret".into(),
                    owner: owner.clone(),
                    principal: "dr-test".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    destination_identity: "orthanc-lab-1".into(),
                    patient_id: "PAT1".into(),
                    issuer_of_patient_id: String::new(),
                    study_instance_uid: "1.2.3".into(),
                    original_attributes: OriginalAttributes::default(),
                    identity_established: true,
                    status: RetrievalStatus::Ready,
                    created_at: now.clone(),
                    expires_at: later.clone(),
                    inputs: Vec::new(),
                    manifest_digest: Some("d".into()),
                    error: None,
                },
            );
            st.exports.insert(
                "exp-1".into(),
                ExportRecord {
                    export_id: "exp-1".into(),
                    retrieval_id: "ret-1".into(),
                    owner: owner.clone(),
                    principal: "dr-test".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    destination_identity: "orthanc-lab-1".into(),
                    family: "derivedMR".into(),
                    method: json!({}),
                    result_digest: "res".into(),
                    mapping: json!({}),
                    referenced_seg: None,
                    natural_key_digest: "nk".into(),
                    source_inventory_digest: "si".into(),
                    request_key_digest: "rk".into(),
                    series_instance_uid: "1.2.3.1".into(),
                    status: ExportStatus::Sealed,
                    slots: vec![ExportSlotRecord {
                        slot: 0,
                        sop_instance_uid: "1.2.3.1.1".into(),
                        sha256: Some("abc".into()),
                        bytes: 10,
                        sop_class_uid: Some(crate::pacs::dicom::SOP_MR_IMAGE_STORAGE.into()),
                        transfer_syntax_uid: Some(crate::pacs::dicom::TS_EXPLICIT_VR_LE.into()),
                        source_image_sop_uids: Vec::new(),
                        segment_numbers: Vec::new(),
                    }],
                    manifest_digest: Some("m".into()),
                    transfer_id: Some("tr-1".into()),
                    created_at: now.clone(),
                    expires_at: later.clone(),
                },
            );
            st.transfers.insert(
                "tr-1".into(),
                TransferRecord {
                    transfer_id: "tr-1".into(),
                    owner: owner.clone(),
                    principal: "dr-test".into(),
                    direction: TransferDirection::Delivery,
                    resource_id: "exp-1".into(),
                    node_id: "lab".into(),
                    profile_revision: "r1".into(),
                    state: TransferState::Partial,
                    sequence: 3,
                    created_at: now,
                    expires_at: later,
                    cancellation_requested: false,
                    objects: vec![TransferObjectRecord {
                        slot: 0,
                        sop_instance_uid: "1.2.3.1.1".into(),
                        status: SlotTransferStatus::Rejected,
                        dispatch_intent_persisted: true,
                        adapter_operation_id: None,
                        adapter_local_id: None,
                        warning: None,
                        error: Some("rejected".into()),
                    }],
                    aggregate_receipt: None,
                    verification: VerificationRecord::default(),
                    warnings: Vec::new(),
                    error: None,
                    revision_authorizations: Vec::new(),
                    operator_authorized_resume: false,
                },
            );
            store.persist_state(&st).unwrap();
        }

        // Provoke persist_state failure at retry commit via a directory at state.pending.
        let pending = dir.path().join("pacs/state.pending");
        fs::create_dir_all(&pending).unwrap();

        let err = store
            .retry_transfer(&owner, &token, "tr-1", "retry-k1")
            .await
            .unwrap_err();
        assert_eq!(err.code, "runner-unavailable");

        {
            let st = store.state.lock().unwrap();
            let t = &st.transfers["tr-1"];
            assert_eq!(t.state, TransferState::Partial);
            assert_eq!(t.sequence, 3);
            assert_eq!(t.objects[0].status, SlotTransferStatus::Rejected);
            assert!(
                !st.idempotency
                    .contains_key(&format!("{owner}:retry:tr-1:retry-k1")),
                "failed retry must remove its idempotency record"
            );
        }

        // Once the obstacle is gone, retrying succeeds cleanly.
        fs::remove_dir(&pending).unwrap();
        let snap = store
            .retry_transfer(&owner, &token, "tr-1", "retry-k1")
            .await
            .unwrap();
        assert_eq!(snap["state"], "queued");
        assert_eq!(snap["sequence"], 4);
    }
}
