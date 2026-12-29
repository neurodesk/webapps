//! Destination adapters (`find`, `series_inventory`, `retrieve`, `store`,
//! `verify_query`, `delete_local`, `list_local_instances`) for Orthanc
//! (DIMSE), DICOMweb and an in-memory test backend.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rand::RngCore;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::config::{AdapterConfig, PacsNodeConfig, RetrieveMethod};
use super::dicom::{is_valid_uid, parse_dicom};

const MAX_PACS_JSON_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const MULTIPART_HEADER_OVERHEAD_BYTES: u64 = 64 * 1024;

fn validate_orthanc_id<'a>(id: &'a str, label: &str) -> Result<&'a str, String> {
    if !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Ok(id)
    } else {
        Err(format!("PACS adapter returned invalid {label} identifier"))
    }
}

fn validate_dicom_uid<'a>(uid: &'a str, label: &str) -> Result<&'a str, String> {
    if is_valid_uid(uid) {
        Ok(uid)
    } else {
        Err(format!("invalid DICOM {label} UID"))
    }
}

async fn read_bounded_response(
    mut resp: reqwest::Response,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err("limit-exceeded".to_string());
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "read-failed".to_string())? {
        let next_len = (out.len() as u64).saturating_add(chunk.len() as u64);
        if next_len > max_bytes {
            return Err("limit-exceeded".to_string());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn generate_stow_boundary(payload: &[u8]) -> String {
    let mut rng = rand::rng();
    for _ in 0..8 {
        let mut raw = [0u8; 16];
        rng.fill_bytes(&mut raw);
        let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let candidate = format!("nd-pacs-stow-{hex}");
        let needle = candidate.as_bytes();
        if !payload.windows(needle.len()).any(|w| w == needle) {
            return candidate;
        }
    }
    let mut raw = [0u8; 24];
    rng.fill_bytes(&mut raw);
    let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    format!("nd-pacs-stow-{hex}")
}

/// Study-level search filters supplied by the client (after policy checks).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFilters {
    #[serde(default)]
    pub patient_id: Option<String>,
    #[serde(default)]
    pub patient_name: Option<String>,
    #[serde(default)]
    pub study_date: Option<String>,
    #[serde(default)]
    pub accession_number: Option<String>,
    #[serde(default)]
    pub study_instance_uid: Option<String>,
    #[serde(default)]
    pub study_description: Option<String>,
    #[serde(default)]
    pub modality: Option<String>,
}

/// Series summary returned from a remote search.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSeriesSummary {
    pub series_instance_uid: String,
    pub modality: String,
    pub series_description: String,
    pub series_number: Option<i32>,
    pub instance_count: Option<usize>,
}

/// Study summary returned from a remote search.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStudySummary {
    pub study_instance_uid: String,
    pub patient_id: String,
    pub issuer_of_patient_id: String,
    pub patient_name: String,
    pub patient_birth_date: String,
    pub patient_sex: String,
    pub accession_number: String,
    pub study_date: String,
    pub study_description: String,
    pub series: Vec<RemoteSeriesSummary>,
}

/// Result of retrieving one SOP instance from a remote PACS.
#[derive(Debug, Clone)]
pub struct RetrievedInstance {
    pub sop_instance_uid: String,
    pub bytes: Vec<u8>,
    /// Private gateway-adapter handle (e.g. Orthanc instance ID) to purge on cleanup.
    pub adapter_local_id: Option<String>,
}

/// Structured retrieval failure preserving any partially staged local adapter IDs
/// so the gateway can durably purge them without leaking spool storage.
#[derive(Debug, Clone)]
pub struct RetrieveFailure {
    pub code: &'static str,
    pub message: String,
    pub partial_local_ids: Vec<String>,
}

impl RetrieveFailure {
    fn stopped() -> Self {
        Self {
            code: "dispatch-stopped",
            message: "Archive request cancelled or no longer authorized".into(),
            partial_local_ids: Vec::new(),
        }
    }
}

/// Result of storing one sealed DICOM object to a destination.
#[derive(Debug, Clone)]
pub struct StoreReceipt {
    pub outcome: StoreSlotOutcome,
    pub adapter_operation_id: Option<String>,
    pub adapter_local_id: Option<String>,
    pub warning: Option<String>,
    pub error: Option<String>,
}

/// Adapter-proved outcome for a single delivered slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StoreSlotOutcome {
    Accepted,
    AcceptedWithWarning,
    Rejected,
    Unknown,
}

/// Fault-injection mode for the in-memory test backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MemoryStoreBehavior {
    #[default]
    AcceptAll,
    RejectSlot(usize),
    UnknownSlot(usize),
    WarnSlot(usize),
    RejectDuplicate,
}

type StoreTransform = Arc<dyn Fn(usize, &[u8]) -> Vec<u8> + Send + Sync>;
type HookCallback = Arc<dyn Fn(&str) + Send + Sync>;

/// Shared state for an in-memory remote PACS (used by unit & conformance tests).
#[derive(Default)]
pub struct MemoryPacs {
    inner: Mutex<MemoryPacsInner>,
}

impl std::fmt::Debug for MemoryPacs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryPacs").finish()
    }
}

#[derive(Default)]
struct MemoryPacsInner {
    remote: BTreeMap<String, Vec<u8>>,
    local_copies: BTreeMap<String, Vec<u8>>,
    store_behavior: MemoryStoreBehavior,
    store_transform: Option<StoreTransform>,
    on_verify_query: Option<HookCallback>,
    retrieve_calls: usize,
    read_back_calls: usize,
    delay_ms: u64,
    next_op: u64,
}

impl MemoryPacs {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn insert_remote(&self, bytes: Vec<u8>) -> Result<String, String> {
        let parsed = parse_dicom(&bytes)?;
        let uid = parsed.sop_instance_uid.clone();
        self.inner.lock().unwrap().remote.insert(uid.clone(), bytes);
        Ok(uid)
    }

    pub fn remove_remote(&self, sop_uid: &str) {
        self.inner.lock().unwrap().remote.remove(sop_uid);
    }

    pub fn remote_contains(&self, sop_uid: &str) -> bool {
        self.inner.lock().unwrap().remote.contains_key(sop_uid)
    }

    pub fn remote_bytes(&self, sop_uid: &str) -> Option<Vec<u8>> {
        self.inner.lock().unwrap().remote.get(sop_uid).cloned()
    }

    pub fn local_copy_count(&self) -> usize {
        self.inner.lock().unwrap().local_copies.len()
    }

    pub fn set_store_behavior(&self, behavior: MemoryStoreBehavior) {
        self.inner.lock().unwrap().store_behavior = behavior;
    }

    pub fn set_delay_ms(&self, delay_ms: u64) {
        self.inner.lock().unwrap().delay_ms = delay_ms;
    }

    /// Installs a deterministic byte transform applied when objects are stored
    /// to the simulated remote archive (for testing permitted/unexpected attribute
    /// coercion and pixel tampering during read-back verification).
    pub fn set_store_transform<F>(&self, transform: Option<F>)
    where
        F: Fn(usize, &[u8]) -> Vec<u8> + Send + Sync + 'static,
    {
        self.inner.lock().unwrap().store_transform =
            transform.map(|f| Arc::new(f) as StoreTransform);
    }

    /// Installs a test callback invoked during `verify_query` (e.g. to simulate
    /// owner disconnect or grant revocation mid-verification).
    pub fn set_on_verify_query<F>(&self, hook: Option<F>)
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        self.inner.lock().unwrap().on_verify_query = hook.map(|f| Arc::new(f) as HookCallback);
    }

    pub fn read_back_calls(&self) -> usize {
        self.inner.lock().unwrap().read_back_calls
    }

    pub fn retrieve_calls(&self) -> usize {
        self.inner.lock().unwrap().retrieve_calls
    }
}

/// Runtime adapter instance constructed from a node's private [`AdapterConfig`].
#[derive(Clone)]
pub enum NodeAdapter {
    Orthanc(OrthancAdapter),
    DicomWeb(DicomWebAdapter),
    Memory(Arc<MemoryPacs>),
}

impl NodeAdapter {
    pub fn from_node(
        node: &PacsNodeConfig,
        memory_registry: &mut BTreeMap<String, Arc<MemoryPacs>>,
    ) -> Result<Self, String> {
        match &node.adapter {
            AdapterConfig::Orthanc {
                base_url,
                username,
                password,
                modality,
                retrieve_method,
                move_target_aet,
            } => Ok(NodeAdapter::Orthanc(OrthancAdapter::new(
                base_url.clone(),
                username.clone(),
                password.clone(),
                modality.clone(),
                *retrieve_method,
                move_target_aet.clone(),
            )?)),
            AdapterConfig::DicomWeb {
                qido_url,
                wado_url,
                stow_url,
                username,
                password,
                bearer_token,
            } => Ok(NodeAdapter::DicomWeb(DicomWebAdapter::new(
                qido_url.clone(),
                wado_url.clone(),
                stow_url.clone(),
                username.clone(),
                password.clone(),
                bearer_token.clone(),
            )?)),
            AdapterConfig::Memory { name } => {
                let key = name.clone().unwrap_or_else(|| node.id.clone());
                let mem = memory_registry.entry(key).or_default().clone();
                Ok(NodeAdapter::Memory(mem))
            }
        }
    }

    pub fn kind_name(&self) -> &'static str {
        match self {
            NodeAdapter::Orthanc(_) => "orthanc",
            NodeAdapter::DicomWeb(_) => "dicomweb",
            NodeAdapter::Memory(_) => "memory",
        }
    }

    /// Stable key identifying a shared private local adapter store (e.g. an
    /// Orthanc base URL shared by multiple configured destination nodes).
    pub fn shared_local_store_key(&self) -> Option<String> {
        match self {
            NodeAdapter::Orthanc(a) => Some(format!("orthanc:{}", a.base_url)),
            NodeAdapter::DicomWeb(_) | NodeAdapter::Memory(_) => None,
        }
    }

    pub async fn find(
        &self,
        filters: &SearchFilters,
        max_studies: usize,
    ) -> Result<Vec<RemoteStudySummary>, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.find(filters, max_studies).await,
            NodeAdapter::DicomWeb(a) => a.find(filters, max_studies).await,
            NodeAdapter::Memory(m) => Ok(memory_find(m, filters)),
        }
    }

    pub async fn series_inventory(
        &self,
        study_uid: &str,
        series_uid: &str,
    ) -> Result<Vec<String>, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.series_inventory(study_uid, series_uid).await,
            NodeAdapter::DicomWeb(a) => a.series_inventory(study_uid, series_uid).await,
            NodeAdapter::Memory(m) => Ok(memory_series_inventory(m, study_uid, series_uid)),
        }
    }

    pub async fn retrieve_instances(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uids: &[String],
        spool_limit_bytes: u64,
        allowed: &(dyn Fn() -> bool + Sync),
    ) -> Result<Vec<RetrievedInstance>, RetrieveFailure> {
        match self {
            NodeAdapter::Orthanc(a) => {
                // The receiver lock may have been held by a long read-back.
                // Check again before starting a series-level DIMSE operation.
                if !allowed() {
                    return Err(RetrieveFailure::stopped());
                }
                a.retrieve_instances(study_uid, series_uid, sop_uids, spool_limit_bytes)
                    .await
            }
            NodeAdapter::DicomWeb(a) => {
                a.retrieve_instances(study_uid, series_uid, sop_uids, spool_limit_bytes, allowed)
                    .await
            }
            NodeAdapter::Memory(m) => memory_retrieve(m, sop_uids, spool_limit_bytes).await,
        }
    }

    pub async fn store_object(
        &self,
        slot: usize,
        sop_uid: &str,
        bytes: &[u8],
    ) -> Result<StoreReceipt, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.store_object(bytes).await,
            NodeAdapter::DicomWeb(a) => a.store_object(sop_uid, bytes).await,
            NodeAdapter::Memory(m) => memory_store(m, slot, sop_uid, bytes).await,
        }
    }

    pub async fn verify_query(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uid: &str,
    ) -> Result<bool, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.verify_query(study_uid, series_uid, sop_uid).await,
            NodeAdapter::DicomWeb(a) => a.verify_query(study_uid, series_uid, sop_uid).await,
            NodeAdapter::Memory(m) => {
                let hook = m.inner.lock().unwrap().on_verify_query.clone();
                if let Some(cb) = hook {
                    cb(sop_uid);
                }
                Ok(m.remote_contains(sop_uid))
            }
        }
    }

    /// Reads delivered SOP instances back from the remote destination archive
    /// so the gateway can verify decoded pixels, geometry, identity, references,
    /// units and attribute coercion against the sealed local objects.
    pub async fn read_back_instances(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uids: &[String],
        spool_limit_bytes: u64,
        allowed: &(dyn Fn() -> bool + Sync),
    ) -> Result<Vec<RetrievedInstance>, RetrieveFailure> {
        if let NodeAdapter::Memory(m) = self {
            m.inner.lock().unwrap().read_back_calls += 1;
        }
        self.retrieve_instances(study_uid, series_uid, sop_uids, spool_limit_bytes, allowed)
            .await
    }

    /// Fail-closed purge of any transient local copies matching `sop_uids` or
    /// `extra_local_ids` from the gateway's private adapter store BEFORE
    /// read-back retrieval, so a post-crash stale staging copy cannot mask the
    /// remote destination's stored bytes when `OverwriteInstances` is disabled.
    pub async fn purge_local_sops(
        &self,
        sop_uids: &[String],
        extra_local_ids: &[String],
    ) -> Result<(), String> {
        match self {
            NodeAdapter::Orthanc(a) => a.purge_local_sops(sop_uids, extra_local_ids).await,
            NodeAdapter::DicomWeb(_) => Ok(()),
            NodeAdapter::Memory(m) => {
                let mut guard = m.inner.lock().unwrap();
                for id in extra_local_ids {
                    guard.local_copies.remove(id);
                }
                let sop_set: std::collections::BTreeSet<&str> =
                    sop_uids.iter().map(String::as_str).collect();
                guard.local_copies.retain(|_, bytes| {
                    parse_dicom(bytes)
                        .map(|p| !sop_set.contains(p.sop_instance_uid.as_str()))
                        .unwrap_or(true)
                });
                Ok(())
            }
        }
    }

    pub async fn delete_local(&self, local_ids: &[String]) -> Result<(), String> {
        match self {
            NodeAdapter::Orthanc(a) => a.delete_local(local_ids).await,
            NodeAdapter::DicomWeb(_) => Ok(()),
            NodeAdapter::Memory(m) => {
                let mut guard = m.inner.lock().unwrap();
                for id in local_ids {
                    guard.local_copies.remove(id);
                }
                Ok(())
            }
        }
    }

    /// Lists `(adapter_local_id, sop_instance_uid)` currently present in a
    /// private local adapter store (used for race-free unsolicited quarantine).
    pub async fn list_local_instances(&self) -> Result<Vec<(String, String)>, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.list_local_instances().await,
            NodeAdapter::DicomWeb(_) | NodeAdapter::Memory(_) => Ok(Vec::new()),
        }
    }
}

fn wildcard_match(pattern: &str, value: &str) -> bool {
    let p = pattern.trim().to_ascii_lowercase();
    let v = value.trim().to_ascii_lowercase();
    if p.is_empty() || p == "*" {
        return true;
    }
    if p.contains('*') || p.contains('?') {
        let p_chars: Vec<char> = p.chars().collect();
        let v_chars: Vec<char> = v.chars().collect();
        let mut dp = vec![vec![false; v_chars.len() + 1]; p_chars.len() + 1];
        dp[0][0] = true;
        for i in 1..=p_chars.len() {
            if p_chars[i - 1] == '*' {
                dp[i][0] = dp[i - 1][0];
            }
        }
        for i in 1..=p_chars.len() {
            for j in 1..=v_chars.len() {
                dp[i][j] = if p_chars[i - 1] == '*' {
                    dp[i - 1][j] || dp[i][j - 1]
                } else if p_chars[i - 1] == '?' || p_chars[i - 1] == v_chars[j - 1] {
                    dp[i - 1][j - 1]
                } else {
                    false
                };
            }
        }
        dp[p_chars.len()][v_chars.len()]
    } else {
        v == p
    }
}

fn memory_find(mem: &MemoryPacs, filters: &SearchFilters) -> Vec<RemoteStudySummary> {
    let guard = mem.inner.lock().unwrap();
    let mut studies: BTreeMap<String, RemoteStudySummary> = BTreeMap::new();
    let mut series_counts: BTreeMap<(String, String), RemoteSeriesSummary> = BTreeMap::new();

    for bytes in guard.remote.values() {
        let Ok(parsed) = parse_dicom(bytes) else {
            continue;
        };
        if let Some(ref f) = filters.patient_id {
            if !wildcard_match(f, &parsed.patient_id) {
                continue;
            }
        }
        if let Some(ref f) = filters.patient_name {
            if !wildcard_match(f, &parsed.original_attributes.patient_name) {
                continue;
            }
        }
        if let Some(ref f) = filters.study_date {
            if !wildcard_match(f, &parsed.study_date) {
                continue;
            }
        }
        if let Some(ref f) = filters.accession_number {
            if !wildcard_match(f, &parsed.original_attributes.accession_number) {
                continue;
            }
        }
        if let Some(ref f) = filters.study_instance_uid {
            if !wildcard_match(f, &parsed.study_instance_uid) {
                continue;
            }
        }
        if let Some(ref f) = filters.study_description {
            if !wildcard_match(f, &parsed.study_description) {
                continue;
            }
        }
        if let Some(ref f) = filters.modality {
            if !wildcard_match(f, &parsed.modality) {
                continue;
            }
        }
        studies
            .entry(parsed.study_instance_uid.clone())
            .or_insert_with(|| RemoteStudySummary {
                study_instance_uid: parsed.study_instance_uid.clone(),
                patient_id: parsed.patient_id.clone(),
                issuer_of_patient_id: parsed.issuer_of_patient_id.clone(),
                patient_name: parsed.original_attributes.patient_name.clone(),
                patient_birth_date: parsed.original_attributes.patient_birth_date.clone(),
                patient_sex: parsed.original_attributes.patient_sex.clone(),
                accession_number: parsed.original_attributes.accession_number.clone(),
                study_date: parsed.study_date.clone(),
                study_description: parsed.study_description.clone(),
                series: Vec::new(),
            });
        let s_entry = series_counts
            .entry((
                parsed.study_instance_uid.clone(),
                parsed.series_instance_uid.clone(),
            ))
            .or_insert_with(|| RemoteSeriesSummary {
                series_instance_uid: parsed.series_instance_uid.clone(),
                modality: parsed.modality.clone(),
                series_description: parsed.series_description.clone(),
                series_number: parsed.series_number,
                instance_count: Some(0),
            });
        *s_entry.instance_count.get_or_insert(0) += 1;
    }

    for ((study_uid, _), series) in series_counts {
        if let Some(study) = studies.get_mut(&study_uid) {
            study.series.push(series);
        }
    }
    studies.into_values().collect()
}

fn memory_series_inventory(mem: &MemoryPacs, study_uid: &str, series_uid: &str) -> Vec<String> {
    let guard = mem.inner.lock().unwrap();
    let mut uids = Vec::new();
    for bytes in guard.remote.values() {
        if let Ok(parsed) = parse_dicom(bytes) {
            if parsed.study_instance_uid == study_uid && parsed.series_instance_uid == series_uid {
                uids.push(parsed.sop_instance_uid);
            }
        }
    }
    uids.sort();
    uids
}

async fn memory_retrieve(
    mem: &MemoryPacs,
    sop_uids: &[String],
    spool_limit_bytes: u64,
) -> Result<Vec<RetrievedInstance>, RetrieveFailure> {
    let delay = mem.inner.lock().unwrap().delay_ms;
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    let mut guard = mem.inner.lock().unwrap();
    guard.retrieve_calls += 1;
    let mut out = Vec::with_capacity(sop_uids.len());
    let mut created_ids: Vec<String> = Vec::new();
    let mut spool: u64 = guard.local_copies.values().map(|v| v.len() as u64).sum();
    for uid in sop_uids {
        let Some(bytes) = guard.remote.get(uid).cloned() else {
            for id in &created_ids {
                guard.local_copies.remove(id);
            }
            return Err(RetrieveFailure {
                code: "inventory-changed",
                message: "Remote instance no longer available".into(),
                partial_local_ids: Vec::new(),
            });
        };
        spool = spool.saturating_add(bytes.len() as u64);
        if spool > spool_limit_bytes {
            // Roll back all local copies created in this batch so overflow never leaks!
            for id in &created_ids {
                guard.local_copies.remove(id);
            }
            return Err(RetrieveFailure {
                code: "quota-exceeded",
                message: "gateway receiver spool limit exceeded".into(),
                partial_local_ids: Vec::new(),
            });
        }
        guard.next_op += 1;
        let local_id = format!("mem-local-{}", guard.next_op);
        guard.local_copies.insert(local_id.clone(), bytes.clone());
        created_ids.push(local_id.clone());
        out.push(RetrievedInstance {
            sop_instance_uid: uid.clone(),
            bytes,
            adapter_local_id: Some(local_id),
        });
    }
    Ok(out)
}

async fn memory_store(
    mem: &MemoryPacs,
    slot: usize,
    sop_uid: &str,
    bytes: &[u8],
) -> Result<StoreReceipt, String> {
    let delay = mem.inner.lock().unwrap().delay_ms;
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    let mut guard = mem.inner.lock().unwrap();
    guard.next_op += 1;
    let op_id = format!("mem-op-{}", guard.next_op);
    let local_id = format!("mem-stage-{}", guard.next_op);
    guard.local_copies.insert(local_id.clone(), bytes.to_vec());

    let stored_bytes = match &guard.store_transform {
        Some(transform) => transform(slot, bytes),
        None => bytes.to_vec(),
    };

    match guard.store_behavior {
        MemoryStoreBehavior::RejectDuplicate if guard.remote.contains_key(sop_uid) => {
            Ok(StoreReceipt {
                outcome: StoreSlotOutcome::Rejected,
                adapter_operation_id: Some(op_id),
                adapter_local_id: Some(local_id),
                warning: None,
                error: Some("Duplicate SOPInstanceUID rejected".into()),
            })
        }
        MemoryStoreBehavior::RejectSlot(target) if target == slot => Ok(StoreReceipt {
            outcome: StoreSlotOutcome::Rejected,
            adapter_operation_id: Some(op_id),
            adapter_local_id: Some(local_id),
            warning: None,
            error: Some(format!("destination rejected slot {slot}")),
        }),
        MemoryStoreBehavior::UnknownSlot(target) if target == slot => Ok(StoreReceipt {
            outcome: StoreSlotOutcome::Unknown,
            adapter_operation_id: Some(op_id),
            adapter_local_id: Some(local_id),
            warning: None,
            error: Some("lost destination acknowledgement".into()),
        }),
        MemoryStoreBehavior::WarnSlot(target) if target == slot => {
            guard.remote.insert(sop_uid.to_string(), stored_bytes);
            Ok(StoreReceipt {
                outcome: StoreSlotOutcome::AcceptedWithWarning,
                adapter_operation_id: Some(op_id),
                adapter_local_id: Some(local_id),
                warning: Some("destination coerced optional attribute".into()),
                error: None,
            })
        }
        _ => {
            guard.remote.insert(sop_uid.to_string(), stored_bytes);
            Ok(StoreReceipt {
                outcome: StoreSlotOutcome::Accepted,
                adapter_operation_id: Some(op_id),
                adapter_local_id: Some(local_id),
                warning: None,
                error: None,
            })
        }
    }
}

/// Private Orthanc REST adapter talking DIMSE to a configured remote modality.
#[derive(Clone)]
pub struct OrthancAdapter {
    client: reqwest::Client,
    base_url: String,
    auth_header: Option<String>,
    modality: String,
    retrieve_method: RetrieveMethod,
    move_target_aet: Option<String>,
    pending_jobs: Arc<Mutex<std::collections::BTreeSet<String>>>,
}

impl OrthancAdapter {
    pub fn new(
        base_url: String,
        username: Option<String>,
        password: Option<String>,
        modality: String,
        retrieve_method: RetrieveMethod,
        move_target_aet: Option<String>,
    ) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build Orthanc HTTP client: {e}"))?;
        let auth_header = match (username, password) {
            (Some(u), Some(p)) if !u.is_empty() => Some(format!(
                "Basic {}",
                base64_encode(format!("{u}:{p}").as_bytes())
            )),
            _ => None,
        };
        Ok(Self {
            client,
            base_url: base_url.trim_end_matches('/').to_string(),
            auth_header,
            modality,
            retrieve_method,
            move_target_aet,
            pending_jobs: Arc::default(),
        })
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.auth_header {
            Some(value) => req.header(AUTHORIZATION, value),
            None => req,
        }
    }

    async fn get_json(&self, path: &str) -> Result<Value, String> {
        let resp = self
            .apply_auth(self.client.get(format!("{}{path}", self.base_url)))
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(error = %e.without_url(), "Orthanc GET failed");
                "PACS adapter request failed".to_string()
            })?;
        let status = resp.status();
        let bytes = read_bounded_response(resp, MAX_PACS_JSON_RESPONSE_BYTES)
            .await
            .map_err(|e| {
                tracing::warn!(%e, "Orthanc GET body read failed");
                "PACS adapter response read failed".to_string()
            })?;
        if !status.is_success() {
            tracing::warn!(%status, "Orthanc GET returned error status");
            return Err(format!("PACS adapter returned HTTP {status}"));
        }
        serde_json::from_slice(&bytes).map_err(|_| "PACS adapter returned invalid JSON".to_string())
    }

    async fn post_json(&self, path: &str, body: &Value) -> Result<Value, String> {
        let payload = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        let resp = self
            .apply_auth(
                self.client
                    .post(format!("{}{path}", self.base_url))
                    .header(CONTENT_TYPE, "application/json")
                    .body(payload),
            )
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(error = %e.without_url(), "Orthanc POST failed");
                "PACS adapter request failed".to_string()
            })?;
        let status = resp.status();
        let bytes = read_bounded_response(resp, MAX_PACS_JSON_RESPONSE_BYTES)
            .await
            .map_err(|e| {
                tracing::warn!(%e, "Orthanc POST body read failed");
                "PACS adapter response read failed".to_string()
            })?;
        if !status.is_success() {
            tracing::warn!(%status, "Orthanc POST returned error status");
            return Err(format!("PACS adapter returned HTTP {status}"));
        }
        if bytes.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_slice(&bytes).map_err(|_| "PACS adapter returned invalid JSON".to_string())
    }

    async fn delete_path(&self, path: &str) -> Result<(), String> {
        let resp = self
            .apply_auth(self.client.delete(format!("{}{path}", self.base_url)))
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(error = %e.without_url(), "Orthanc DELETE failed");
                "PACS adapter cleanup failed".to_string()
            })?;
        if resp.status().is_success() || resp.status().as_u16() == 404 {
            return Ok(());
        }
        let status = resp.status();
        tracing::warn!(%status, "Orthanc DELETE returned error status");
        Err(format!("PACS adapter cleanup returned HTTP {status}"))
    }

    async fn run_query(&self, level: &str, query: Value) -> Result<Vec<Value>, String> {
        let created = self
            .post_json(
                &format!("/modalities/{}/query", url_encode(&self.modality)),
                &json!({ "Level": level, "Query": query }),
            )
            .await?;
        let qid = validate_orthanc_id(
            created
                .get("ID")
                .and_then(Value::as_str)
                .ok_or_else(|| "PACS adapter query response missing ID".to_string())?,
            "query",
        )?;
        let result = self.query_answers(qid).await;
        let _ = self.delete_path(&format!("/queries/{qid}")).await;
        result
    }

    async fn query_answers(&self, qid: &str) -> Result<Vec<Value>, String> {
        let indices = self
            .get_json(&format!("/queries/{qid}/answers"))
            .await?
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut answers = Vec::with_capacity(indices.len());
        for index in indices {
            let idx = match &index {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => continue,
            };
            let idx = validate_orthanc_id(&idx, "answer index")?;
            let content = self
                .get_json(&format!("/queries/{qid}/answers/{idx}/content?simplify"))
                .await?;
            answers.push(content);
        }
        Ok(answers)
    }

    async fn find(
        &self,
        filters: &SearchFilters,
        max_studies: usize,
    ) -> Result<Vec<RemoteStudySummary>, String> {
        let mut q = serde_json::Map::new();
        q.insert(
            "PatientID".into(),
            json!(filters.patient_id.as_deref().unwrap_or("")),
        );
        q.insert(
            "PatientName".into(),
            json!(filters.patient_name.as_deref().unwrap_or("")),
        );
        q.insert("IssuerOfPatientID".into(), json!(""));
        q.insert("PatientBirthDate".into(), json!(""));
        q.insert("PatientSex".into(), json!(""));
        q.insert(
            "StudyDate".into(),
            json!(filters.study_date.as_deref().unwrap_or("")),
        );
        q.insert(
            "AccessionNumber".into(),
            json!(filters.accession_number.as_deref().unwrap_or("")),
        );
        q.insert(
            "StudyInstanceUID".into(),
            json!(filters.study_instance_uid.as_deref().unwrap_or("")),
        );
        q.insert(
            "StudyDescription".into(),
            json!(filters.study_description.as_deref().unwrap_or("")),
        );
        q.insert(
            "ModalitiesInStudy".into(),
            json!(filters.modality.as_deref().unwrap_or("")),
        );
        let study_answers = self.run_query("Study", Value::Object(q)).await?;
        // Avoid unbounded per-study series query fan-out if far above cap.
        let fetch_limit = max_studies.saturating_mul(4).max(max_studies + 1);
        let mut studies = Vec::with_capacity(study_answers.len().min(fetch_limit));
        for ans in study_answers.into_iter().take(fetch_limit) {
            let study_uid = str_field(&ans, "StudyInstanceUID");
            if study_uid.is_empty() {
                continue;
            }
            let series_answers = self
                .run_query(
                    "Series",
                    json!({
                        "StudyInstanceUID": study_uid,
                        "SeriesInstanceUID": "",
                        "Modality": filters.modality.as_deref().unwrap_or(""),
                        "SeriesDescription": "",
                        "SeriesNumber": "",
                        "NumberOfSeriesRelatedInstances": ""
                    }),
                )
                .await?;
            let mut series = Vec::with_capacity(series_answers.len());
            for s in series_answers {
                let series_uid = str_field(&s, "SeriesInstanceUID");
                if series_uid.is_empty() {
                    continue;
                }
                let count = str_field(&s, "NumberOfSeriesRelatedInstances")
                    .parse::<usize>()
                    .ok();
                series.push(RemoteSeriesSummary {
                    series_instance_uid: series_uid,
                    modality: str_field(&s, "Modality"),
                    series_description: str_field(&s, "SeriesDescription"),
                    series_number: str_field(&s, "SeriesNumber").parse::<i32>().ok(),
                    instance_count: count,
                });
            }
            studies.push(RemoteStudySummary {
                study_instance_uid: study_uid,
                patient_id: str_field(&ans, "PatientID"),
                issuer_of_patient_id: str_field(&ans, "IssuerOfPatientID"),
                patient_name: str_field(&ans, "PatientName"),
                patient_birth_date: str_field(&ans, "PatientBirthDate"),
                patient_sex: str_field(&ans, "PatientSex"),
                accession_number: str_field(&ans, "AccessionNumber"),
                study_date: str_field(&ans, "StudyDate"),
                study_description: str_field(&ans, "StudyDescription"),
                series,
            });
        }
        Ok(studies)
    }

    async fn series_inventory(
        &self,
        study_uid: &str,
        series_uid: &str,
    ) -> Result<Vec<String>, String> {
        let answers = self
            .run_query(
                "Instance",
                json!({
                    "StudyInstanceUID": study_uid,
                    "SeriesInstanceUID": series_uid,
                    "SOPInstanceUID": ""
                }),
            )
            .await?;
        let mut uids: Vec<String> = answers
            .into_iter()
            .map(|a| str_field(&a, "SOPInstanceUID"))
            .filter(|u| !u.is_empty())
            .collect();
        uids.sort();
        uids.dedup();
        Ok(uids)
    }

    async fn spool_bytes(&self) -> Result<u64, String> {
        let stats = self.get_json("/statistics").await?;
        let disk = stats
            .get("TotalDiskSize")
            .and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
            })
            .unwrap_or(0);
        Ok(disk)
    }

    async fn target_aet(&self) -> Result<String, String> {
        if let Some(aet) = &self.move_target_aet {
            return Ok(aet.clone());
        }
        let sys = self.get_json("/system").await?;
        sys.get("DicomAet")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "PACS adapter missing DicomAet".to_string())
    }

    async fn find_local_ids_for_sops(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uids: &[String],
    ) -> Vec<String> {
        let mut found_ids = Vec::new();
        for sop_uid in sop_uids {
            if let Ok(found) = self
                .post_json(
                    "/tools/find",
                    &json!({
                        "Level": "Instance",
                        "Query": {
                            "StudyInstanceUID": study_uid,
                            "SeriesInstanceUID": series_uid,
                            "SOPInstanceUID": sop_uid
                        }
                    }),
                )
                .await
            {
                if let Some(id) = found
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                {
                    found_ids.push(id.to_string());
                }
            }
        }
        found_ids
    }

    async fn retrieve_instances(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uids: &[String],
        spool_limit_bytes: u64,
    ) -> Result<Vec<RetrievedInstance>, RetrieveFailure> {
        let fail = |code: &'static str, msg: String, partial: Vec<String>| RetrieveFailure {
            code,
            message: msg,
            partial_local_ids: partial,
        };
        if self
            .spool_bytes()
            .await
            .map_err(|e| fail("retrieve-failed", e, Vec::new()))?
            > spool_limit_bytes
        {
            return Err(fail(
                "quota-exceeded",
                "gateway Orthanc receiver spool limit exceeded".into(),
                Vec::new(),
            ));
        }

        let retrieve_body = match self.retrieve_method {
            RetrieveMethod::CMove => {
                let aet = self
                    .target_aet()
                    .await
                    .map_err(|e| fail("retrieve-failed", e, Vec::new()))?;
                json!({ "TargetAet": aet, "Synchronous": false })
            }
            RetrieveMethod::CGet => {
                json!({ "RetrieveMethod": "C-GET", "Synchronous": false })
            }
        };
        let created = self
            .post_json(
                &format!("/modalities/{}/query", url_encode(&self.modality)),
                &json!({
                    "Level": "Series",
                    "Query": {
                        "StudyInstanceUID": study_uid,
                        "SeriesInstanceUID": series_uid
                    }
                }),
            )
            .await
            .map_err(|e| fail("retrieve-failed", e, Vec::new()))?;
        let qid = created.get("ID").and_then(Value::as_str).ok_or_else(|| {
            fail(
                "retrieve-failed",
                "retrieve query missing ID".into(),
                Vec::new(),
            )
        })?;
        let qid = validate_orthanc_id(qid, "query")
            .map_err(|e| fail("retrieve-failed", e, Vec::new()))?;
        let retrieve_res = self
            .post_json(&format!("/queries/{qid}/retrieve"), &retrieve_body)
            .await;
        let _ = self.delete_path(&format!("/queries/{qid}")).await;
        let result = match retrieve_res {
            Ok(job) => {
                self.wait_for_job(&job, Duration::from_secs(120), true)
                    .await
            }
            Err(err) => Err(err),
        };
        if let Err(err) = result {
            let partial = self
                .find_local_ids_for_sops(study_uid, series_uid, sop_uids)
                .await;
            return Err(fail("retrieve-failed", err, partial));
        }

        let after_spool = self
            .spool_bytes()
            .await
            .map_err(|e| fail("retrieve-failed", e, Vec::new()))?;
        if after_spool > spool_limit_bytes {
            let partial = self
                .find_local_ids_for_sops(study_uid, series_uid, sop_uids)
                .await;
            // Shared receiver copies must go through reference-aware cleanup.
            return Err(fail(
                "quota-exceeded",
                "gateway Orthanc receiver spool limit exceeded".into(),
                partial,
            ));
        }

        let mut out = Vec::with_capacity(sop_uids.len());
        let mut received_ids = Vec::with_capacity(sop_uids.len());
        for sop_uid in sop_uids {
            let found = self
                .post_json(
                    "/tools/find",
                    &json!({
                        "Level": "Instance",
                        "Query": {
                            "StudyInstanceUID": study_uid,
                            "SeriesInstanceUID": series_uid,
                            "SOPInstanceUID": sop_uid
                        }
                    }),
                )
                .await
                .map_err(|e| fail("retrieve-failed", e, received_ids.clone()))?;
            let Some(orthanc_id) = found
                .as_array()
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
            else {
                return Err(fail(
                    "inventory-changed",
                    "Expected instance not received by gateway".into(),
                    received_ids,
                ));
            };
            let orthanc_id = validate_orthanc_id(&orthanc_id, "instance")
                .map_err(|msg| fail("retrieve-failed", msg, received_ids.clone()))?
                .to_string();
            received_ids.push(orthanc_id.clone());
            let resp = self
                .apply_auth(
                    self.client
                        .get(format!("{}/instances/{orthanc_id}/file", self.base_url)),
                )
                .send()
                .await
                .map_err(|e| {
                    tracing::warn!(error = %e.without_url(), "Orthanc instance download failed");
                    fail(
                        "retrieve-failed",
                        "PACS adapter instance download failed".into(),
                        received_ids.clone(),
                    )
                })?;
            if !resp.status().is_success() {
                return Err(fail(
                    "retrieve-failed",
                    format!(
                        "PACS adapter instance download returned HTTP {}",
                        resp.status()
                    ),
                    received_ids,
                ));
            }
            let remaining = spool_limit_bytes.saturating_sub(
                out.iter()
                    .map(|inst: &RetrievedInstance| inst.bytes.len() as u64)
                    .sum::<u64>(),
            );
            let bytes = read_bounded_response(resp, remaining)
                .await
                .map_err(|err| {
                    if err == "limit-exceeded" {
                        fail(
                            "quota-exceeded",
                            "gateway receiver spool limit exceeded during Orthanc retrieve".into(),
                            received_ids.clone(),
                        )
                    } else {
                        fail(
                            "retrieve-failed",
                            "PACS adapter instance body read failed".into(),
                            received_ids.clone(),
                        )
                    }
                })?;
            out.push(RetrievedInstance {
                sop_instance_uid: sop_uid.clone(),
                bytes,
                adapter_local_id: Some(orthanc_id),
            });
        }
        Ok(out)
    }

    async fn store_object(&self, bytes: &[u8]) -> Result<StoreReceipt, String> {
        let upload = self
            .apply_auth(
                self.client
                    .post(format!("{}/instances", self.base_url))
                    .header(CONTENT_TYPE, "application/dicom")
                    .body(bytes.to_vec()),
            )
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(error = %e.without_url(), "Orthanc local stage upload failed");
                "PACS adapter staging upload failed".to_string()
            })?;
        let status = upload.status();
        let body = upload
            .bytes()
            .await
            .map_err(|_| "PACS adapter upload read failed".to_string())?;
        if !status.is_success() {
            return Err(format!(
                "PACS adapter staging upload returned HTTP {status}"
            ));
        }
        let parsed: Value =
            serde_json::from_slice(&body).map_err(|_| "invalid adapter upload JSON".to_string())?;
        let local_id = parsed
            .get("ID")
            .and_then(Value::as_str)
            .ok_or_else(|| "adapter upload response missing ID".to_string())?
            .to_string();

        let job_resp = self
            .post_json(
                &format!("/modalities/{}/store", self.modality),
                &json!({ "Resources": [&local_id], "Synchronous": false }),
            )
            .await;
        let job_val = match job_resp {
            Ok(v) => v,
            Err(err) => {
                return Ok(StoreReceipt {
                    outcome: StoreSlotOutcome::Unknown,
                    adapter_operation_id: None,
                    adapter_local_id: Some(local_id),
                    warning: None,
                    error: Some(err),
                });
            }
        };
        let result = self
            .wait_for_job(&job_val, Duration::from_secs(30), false)
            .await;
        // A lost C-STORE response is ambiguous. Never retry it as a rejection.
        Ok(StoreReceipt {
            outcome: if result.is_ok() {
                StoreSlotOutcome::Accepted
            } else {
                StoreSlotOutcome::Unknown
            },
            adapter_operation_id: job_val
                .get("ID")
                .and_then(Value::as_str)
                .and_then(|id| validate_orthanc_id(id, "job").ok())
                .map(str::to_owned),
            adapter_local_id: Some(local_id),
            warning: None,
            error: result.err(),
        })
    }

    // Synchronous retrieval also creates an Orthanc job but hides its ID.
    // Request the handle explicitly so only this operation's history is removed.
    async fn wait_for_job(
        &self,
        response: &Value,
        timeout: Duration,
        retrieval: bool,
    ) -> Result<(), String> {
        let id = response
            .get("ID")
            .and_then(Value::as_str)
            .ok_or("Orthanc response missing job ID")?;
        let path = format!("/jobs/{}", validate_orthanc_id(id, "job")?);
        let poll = async {
            loop {
                match self.job_state(&path).await {
                    Ok(Some(state)) if state == "Success" => return Ok(()),
                    Ok(Some(state)) if state == "Failure" => {
                        return Err("Orthanc job failed (outcome uncertain)".into())
                    }
                    Ok(None) => return Err("Orthanc job missing (outcome uncertain)".into()),
                    Ok(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                    Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
                }
            }
        };
        let limit = Duration::from_secs(3);
        let result = match tokio::time::timeout(timeout, poll).await {
            Ok(result) => result,
            Err(_) => {
                if retrieval {
                    let cancel = format!("{path}/cancel");
                    let _ = tokio::time::timeout(limit, self.post_json(&cancel, &json!({}))).await;
                }
                self.pending_jobs.lock().unwrap().insert(path);
                return Err("Orthanc job timed out (outcome uncertain)".into());
            }
        };
        // Never invalidate a receipt because a cleanup request failed.
        if !matches!(
            tokio::time::timeout(limit, self.delete_path(&path)).await,
            Ok(Ok(()))
        ) {
            self.pending_jobs.lock().unwrap().insert(path);
            tracing::warn!("Deferred cleanup of completed Orthanc job");
        }
        result
    }

    async fn job_state(&self, path: &str) -> Result<Option<String>, ()> {
        let response = self
            .apply_auth(self.client.get(format!("{}{path}", self.base_url)))
            .send()
            .await
            .map_err(|_| ())?;
        if response.status().as_u16() == 404 {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(());
        }
        let bytes = read_bounded_response(response, MAX_PACS_JSON_RESPONSE_BYTES)
            .await
            .map_err(|_| ())?;
        let job: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
        Ok(Some(
            job.get("State")
                .and_then(Value::as_str)
                .ok_or(())?
                .to_owned(),
        ))
    }

    // Only reap jobs that this adapter submitted and stopped polling.
    pub(super) async fn reap_jobs(&self) {
        let pending = self.pending_jobs.lock().unwrap().clone();
        for path in pending {
            let finished = match self.job_state(&path).await {
                Ok(None) => true,
                Ok(Some(s)) if s == "Success" || s == "Failure" => {
                    self.delete_path(&path).await.is_ok()
                }
                _ => false,
            };
            if finished {
                self.pending_jobs.lock().unwrap().remove(&path);
            }
        }
    }

    async fn verify_query(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uid: &str,
    ) -> Result<bool, String> {
        let answers = self
            .run_query(
                "Instance",
                json!({
                    "StudyInstanceUID": study_uid,
                    "SeriesInstanceUID": series_uid,
                    "SOPInstanceUID": sop_uid
                }),
            )
            .await?;
        Ok(answers
            .iter()
            .any(|a| str_field(a, "SOPInstanceUID") == sop_uid))
    }

    async fn delete_local(&self, local_ids: &[String]) -> Result<(), String> {
        for id in local_ids {
            let id = validate_orthanc_id(id, "instance")?;
            self.delete_path(&format!("/instances/{id}")).await?;
        }
        Ok(())
    }

    async fn find_all_local_ids_for_sop(&self, sop_uid: &str) -> Result<Vec<String>, String> {
        let found = self
            .post_json(
                "/tools/find",
                &json!({
                    "Level": "Instance",
                    "Query": {
                        "SOPInstanceUID": sop_uid
                    }
                }),
            )
            .await?;
        let arr = found
            .as_array()
            .ok_or_else(|| "PACS adapter /tools/find returned non-array".to_string())?;
        let mut ids = Vec::with_capacity(arr.len());
        for entry in arr {
            let id = entry
                .as_str()
                .ok_or_else(|| "PACS adapter /tools/find returned non-string ID".to_string())?;
            ids.push(id.to_string());
        }
        Ok(ids)
    }

    async fn purge_local_sops(
        &self,
        sop_uids: &[String],
        extra_local_ids: &[String],
    ) -> Result<(), String> {
        let mut deleted = std::collections::BTreeSet::new();
        for id in extra_local_ids {
            let id = validate_orthanc_id(id, "instance")?;
            if deleted.insert(id.to_string()) {
                self.delete_path(&format!("/instances/{id}")).await?;
            }
        }
        for sop_uid in sop_uids {
            let ids = self.find_all_local_ids_for_sop(sop_uid).await?;
            for id in ids {
                let id = validate_orthanc_id(&id, "instance")?;
                if deleted.insert(id.to_string()) {
                    self.delete_path(&format!("/instances/{id}")).await?;
                }
            }
            let remaining = self.find_all_local_ids_for_sop(sop_uid).await?;
            if !remaining.is_empty() {
                return Err(format!(
                    "gateway local Orthanc still retains {} stale copy(ies) of requested instance",
                    remaining.len()
                ));
            }
        }
        Ok(())
    }

    async fn list_local_instances(&self) -> Result<Vec<(String, String)>, String> {
        let instances = self
            .get_json("/instances")
            .await?
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::with_capacity(instances.len());
        for item in instances {
            let Some(id) = item.as_str() else { continue };
            let Ok(id) = validate_orthanc_id(id, "instance") else {
                continue;
            };
            let Ok(tags) = self
                .get_json(&format!("/instances/{id}/simplified-tags"))
                .await
            else {
                continue;
            };
            out.push((id.to_string(), str_field(&tags, "SOPInstanceUID")));
        }
        Ok(out)
    }
}

/// Extracts the first DICOM part from a `multipart/related` HTTP body.
pub fn extract_multipart_dicom(content_type: &str, body: &[u8]) -> Result<Vec<u8>, String> {
    let lower = content_type.to_ascii_lowercase();
    if lower.starts_with("application/dicom") {
        return Ok(body.to_vec());
    }
    if !lower.contains("multipart/related") {
        return Err(format!("unsupported WADO-RS Content-Type '{content_type}'"));
    }
    let boundary = content_type
        .split(';')
        .skip(1)
        .find_map(|param| {
            let (k, v) = param.split_once('=')?;
            if k.trim().eq_ignore_ascii_case("boundary") {
                Some(v.trim().trim_matches('"').to_string())
            } else {
                None
            }
        })
        .filter(|b| !b.is_empty())
        .ok_or_else(|| "multipart/related response missing boundary parameter".to_string())?;

    let delim = format!("--{boundary}");
    let delim_bytes = delim.as_bytes();
    let start = find_bytes(body, delim_bytes)
        .ok_or_else(|| "multipart boundary not found in WADO-RS body".to_string())?
        + delim_bytes.len();
    let rest = &body[start..];
    let header_sep = find_bytes(rest, b"\r\n\r\n")
        .map(|i| (i, 4usize))
        .or_else(|| find_bytes(rest, b"\n\n").map(|i| (i, 2usize)))
        .ok_or_else(|| "multipart part missing header terminator".to_string())?;
    let payload_start = header_sep.0 + header_sep.1;
    let payload_rest = &rest[payload_start..];
    let end_marker = format!("\r\n--{boundary}");
    let end_marker_lf = format!("\n--{boundary}");
    let payload_end = find_bytes(payload_rest, end_marker.as_bytes())
        .or_else(|| find_bytes(payload_rest, end_marker_lf.as_bytes()))
        .or_else(|| find_bytes(payload_rest, delim_bytes))
        .ok_or_else(|| "multipart closing boundary not found".to_string())?;
    Ok(payload_rest[..payload_end].to_vec())
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Parses a DICOMweb STOW-RS `application/dicom+json` response for `sop_uid`
/// according to DICOM PS3.18 §10.5.3.
pub fn classify_stow_response(status: u16, body: &[u8], sop_uid: &str) -> StoreReceipt {
    // 5xx, 408, 429 are ambiguous server/transport states -> unknown (never retry blindly!).
    if status >= 500 || status == 408 || status == 429 {
        return StoreReceipt {
            outcome: StoreSlotOutcome::Unknown,
            adapter_operation_id: None,
            adapter_local_id: None,
            warning: None,
            error: Some(format!("STOW-RS returned ambiguous HTTP {status}")),
        };
    }
    // Conclusive 4xx validation/auth rejections before storage.
    if (400..500).contains(&status) {
        return StoreReceipt {
            outcome: StoreSlotOutcome::Rejected,
            adapter_operation_id: None,
            adapter_local_id: None,
            warning: None,
            error: Some(format!("STOW-RS rejected object with HTTP {status}")),
        };
    }
    if status != 200 && status != 202 {
        return StoreReceipt {
            outcome: StoreSlotOutcome::Unknown,
            adapter_operation_id: None,
            adapter_local_id: None,
            warning: None,
            error: Some(format!("STOW-RS returned unexpected HTTP {status}")),
        };
    }

    let parsed: Option<Value> = if body.is_empty() {
        None
    } else {
        serde_json::from_slice(body).ok()
    };
    if let Some(doc) = parsed {
        // FailedSOPSequence (0008,1198)
        if let Some(failed) = doc
            .get("00081198")
            .and_then(|v| v.get("Value"))
            .and_then(Value::as_array)
        {
            for item in failed {
                let item_uid = dicom_json_str(item, "00081155");
                if item_uid.is_empty() || item_uid == sop_uid {
                    let reason = dicom_json_str(item, "00081197");
                    return StoreReceipt {
                        outcome: StoreSlotOutcome::Rejected,
                        adapter_operation_id: None,
                        adapter_local_id: None,
                        warning: None,
                        error: Some(if reason.is_empty() {
                            "STOW-RS listed SOP in FailedSOPSequence".into()
                        } else {
                            reason
                                .parse::<u16>()
                                .map(|code| format!("STOW-RS FailedSOPSequence reason {code}"))
                                .unwrap_or_else(|_| {
                                    "STOW-RS returned invalid failure reason".into()
                                })
                        }),
                    };
                }
            }
        }
        // ReferencedSOPSequence (0008,1199)
        if let Some(referenced) = doc
            .get("00081199")
            .and_then(|v| v.get("Value"))
            .and_then(Value::as_array)
        {
            for item in referenced {
                if dicom_json_str(item, "00081155") == sop_uid {
                    let warning_reason = dicom_json_str(item, "00081196");
                    if !warning_reason.is_empty() || status == 202 {
                        return StoreReceipt {
                            outcome: StoreSlotOutcome::AcceptedWithWarning,
                            adapter_operation_id: None,
                            adapter_local_id: None,
                            warning: Some(if warning_reason.is_empty() {
                                "STOW-RS accepted with HTTP 202 warning".into()
                            } else {
                                warning_reason
                                    .parse::<u16>()
                                    .map(|code| format!("STOW-RS WarningReason {code}"))
                                    .unwrap_or_else(|_| {
                                        "STOW-RS returned invalid warning reason".into()
                                    })
                            }),
                            error: None,
                        };
                    }
                    return StoreReceipt {
                        outcome: StoreSlotOutcome::Accepted,
                        adapter_operation_id: None,
                        adapter_local_id: None,
                        warning: None,
                        error: None,
                    };
                }
            }
        }
    }

    // Any HTTP 200/202 without explicit per-SOP confirmation in DICOM+JSON (e.g. HTML
    // login page, empty body, truncated JSON, or unrelated SOP) is classified Unknown.
    StoreReceipt {
        outcome: StoreSlotOutcome::Unknown,
        adapter_operation_id: None,
        adapter_local_id: None,
        warning: None,
        error: Some(format!(
            "STOW-RS returned HTTP {status} without per-SOP DICOM+JSON confirmation"
        )),
    }
}

/// Gateway-side DICOMweb adapter (QIDO-RS, WADO-RS, STOW-RS).
#[derive(Clone)]
pub struct DicomWebAdapter {
    client: reqwest::Client,
    qido_url: String,
    wado_url: String,
    stow_url: String,
    auth_header: Option<String>,
}

impl DicomWebAdapter {
    pub fn new(
        qido_url: String,
        wado_url: String,
        stow_url: String,
        username: Option<String>,
        password: Option<String>,
        bearer_token: Option<String>,
    ) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build DICOMweb HTTP client: {e}"))?;
        let auth_header = if let Some(tok) = bearer_token.filter(|t| !t.is_empty()) {
            Some(format!("Bearer {tok}"))
        } else if let (Some(u), Some(p)) = (username, password) {
            if !u.is_empty() {
                Some(format!(
                    "Basic {}",
                    base64_encode(format!("{u}:{p}").as_bytes())
                ))
            } else {
                None
            }
        } else {
            None
        };
        Ok(Self {
            client,
            qido_url: qido_url.trim_end_matches('/').to_string(),
            wado_url: wado_url.trim_end_matches('/').to_string(),
            stow_url: stow_url.trim_end_matches('/').to_string(),
            auth_header,
        })
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.auth_header {
            Some(v) => req.header(AUTHORIZATION, v),
            None => req,
        }
    }

    async fn qido_get(&self, url: &str) -> Result<Vec<Value>, String> {
        let resp = self
            .apply_auth(
                self.client
                    .get(url)
                    .header(ACCEPT, "application/dicom+json"),
            )
            .send()
            .await
            .map_err(|e| {
                tracing::warn!(error = %e.without_url(), "QIDO-RS request failed");
                "PACS adapter QIDO-RS request failed".to_string()
            })?;
        if resp.status().as_u16() == 204 {
            return Ok(Vec::new());
        }
        let status = resp.status();
        let bytes = read_bounded_response(resp, MAX_PACS_JSON_RESPONSE_BYTES)
            .await
            .map_err(|_| "PACS adapter read failed".to_string())?;
        if !status.is_success() {
            return Err(format!("PACS adapter QIDO-RS returned HTTP {status}"));
        }
        serde_json::from_slice(&bytes)
            .map_err(|_| "PACS adapter returned invalid QIDO-RS JSON".to_string())
    }

    async fn find(
        &self,
        filters: &SearchFilters,
        max_studies: usize,
    ) -> Result<Vec<RemoteStudySummary>, String> {
        let mut params: Vec<(&str, &str)> = Vec::new();
        if let Some(v) = filters.patient_id.as_deref().filter(|s| !s.is_empty()) {
            params.push(("PatientID", v));
        }
        if let Some(v) = filters.patient_name.as_deref().filter(|s| !s.is_empty()) {
            params.push(("PatientName", v));
        }
        if let Some(v) = filters.study_date.as_deref().filter(|s| !s.is_empty()) {
            params.push(("StudyDate", v));
        }
        if let Some(v) = filters
            .accession_number
            .as_deref()
            .filter(|s| !s.is_empty())
        {
            params.push(("AccessionNumber", v));
        }
        if let Some(v) = filters
            .study_instance_uid
            .as_deref()
            .filter(|s| !s.is_empty())
        {
            params.push(("StudyInstanceUID", v));
        }
        if let Some(v) = filters
            .study_description
            .as_deref()
            .filter(|s| !s.is_empty())
        {
            params.push(("StudyDescription", v));
        }
        if let Some(v) = filters.modality.as_deref().filter(|s| !s.is_empty()) {
            params.push(("ModalitiesInStudy", v));
        }
        let query = params
            .iter()
            .map(|(k, v)| format!("{k}={}", url_encode(v)))
            .collect::<Vec<_>>()
            .join("&");
        let url = format!("{}/studies?{query}", self.qido_url);
        let studies_json = self.qido_get(&url).await?;
        let fetch_limit = max_studies.saturating_mul(4).max(max_studies + 1);
        let mut out = Vec::new();
        for item in studies_json.into_iter().take(fetch_limit) {
            let study_uid = dicom_json_str(&item, "0020000D");
            if !is_valid_uid(&study_uid) {
                continue;
            }
            let series_json = self
                .qido_get(&format!("{}/studies/{study_uid}/series", self.qido_url))
                .await?;
            let series = series_json
                .iter()
                .filter_map(|s| {
                    let suid = dicom_json_str(s, "0020000E");
                    if !is_valid_uid(&suid) {
                        return None;
                    }
                    Some(RemoteSeriesSummary {
                        series_instance_uid: suid,
                        modality: dicom_json_str(s, "00080060"),
                        series_description: dicom_json_str(s, "0008103E"),
                        series_number: dicom_json_str(s, "00200011").parse().ok(),
                        instance_count: dicom_json_str(s, "00201209").parse().ok(),
                    })
                })
                .collect();
            out.push(RemoteStudySummary {
                study_instance_uid: study_uid,
                patient_id: dicom_json_str(&item, "00100020"),
                issuer_of_patient_id: dicom_json_str(&item, "00100021"),
                patient_name: dicom_json_str(&item, "00100010"),
                patient_birth_date: dicom_json_str(&item, "00100030"),
                patient_sex: dicom_json_str(&item, "00100040"),
                accession_number: dicom_json_str(&item, "00080050"),
                study_date: dicom_json_str(&item, "00080020"),
                study_description: dicom_json_str(&item, "00081030"),
                series,
            });
        }
        Ok(out)
    }

    async fn series_inventory(
        &self,
        study_uid: &str,
        series_uid: &str,
    ) -> Result<Vec<String>, String> {
        let study_uid = validate_dicom_uid(study_uid, "study")?;
        let series_uid = validate_dicom_uid(series_uid, "series")?;
        let items = self
            .qido_get(&format!(
                "{}/studies/{study_uid}/series/{series_uid}/instances",
                self.qido_url
            ))
            .await?;
        let mut uids: Vec<String> = items
            .iter()
            .map(|i| dicom_json_str(i, "00080018"))
            .filter(|u| is_valid_uid(u))
            .collect();
        uids.sort();
        uids.dedup();
        Ok(uids)
    }

    async fn retrieve_instances(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uids: &[String],
        spool_limit_bytes: u64,
        allowed: &(dyn Fn() -> bool + Sync),
    ) -> Result<Vec<RetrievedInstance>, RetrieveFailure> {
        let study_uid =
            validate_dicom_uid(study_uid, "study").map_err(|message| RetrieveFailure {
                code: "retrieve-failed",
                message,
                partial_local_ids: Vec::new(),
            })?;
        let series_uid =
            validate_dicom_uid(series_uid, "series").map_err(|message| RetrieveFailure {
                code: "retrieve-failed",
                message,
                partial_local_ids: Vec::new(),
            })?;
        let mut out = Vec::with_capacity(sop_uids.len());
        let mut total_bytes = 0u64;
        for sop_uid in sop_uids {
            if !allowed() {
                return Err(RetrieveFailure::stopped());
            }
            let sop_uid_str =
                validate_dicom_uid(sop_uid, "SOP instance").map_err(|message| RetrieveFailure {
                    code: "retrieve-failed",
                    message,
                    partial_local_ids: Vec::new(),
                })?;
            let url = format!(
                "{}/studies/{study_uid}/series/{series_uid}/instances/{sop_uid_str}",
                self.wado_url
            );
            let resp = self
                .apply_auth(self.client.get(&url).header(
                    ACCEPT,
                    "multipart/related; type=\"application/dicom\", application/dicom",
                ))
                .send()
                .await
                .map_err(|e| {
                    tracing::warn!(error = %e.without_url(), "WADO-RS request failed");
                    RetrieveFailure {
                        code: "retrieve-failed",
                        message: "PACS adapter WADO-RS retrieve failed".into(),
                        partial_local_ids: Vec::new(),
                    }
                })?;
            let status = resp.status();
            let content_type = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/dicom")
                .to_string();
            if status.as_u16() == 404 {
                return Err(RetrieveFailure {
                    code: "inventory-changed",
                    message: "Remote instance not found via WADO-RS".into(),
                    partial_local_ids: Vec::new(),
                });
            }
            if !status.is_success() {
                return Err(RetrieveFailure {
                    code: "retrieve-failed",
                    message: format!("PACS adapter WADO-RS returned HTTP {status}"),
                    partial_local_ids: Vec::new(),
                });
            }
            let remaining = spool_limit_bytes
                .saturating_sub(total_bytes)
                .saturating_add(MULTIPART_HEADER_OVERHEAD_BYTES);
            let raw = read_bounded_response(resp, remaining)
                .await
                .map_err(|err| {
                    if err == "limit-exceeded" {
                        RetrieveFailure {
                            code: "quota-exceeded",
                            message:
                                "gateway receiver spool limit exceeded during WADO-RS retrieve"
                                    .into(),
                            partial_local_ids: Vec::new(),
                        }
                    } else {
                        RetrieveFailure {
                            code: "retrieve-failed",
                            message: "PACS adapter WADO-RS body read failed".into(),
                            partial_local_ids: Vec::new(),
                        }
                    }
                })?;
            let bytes =
                extract_multipart_dicom(&content_type, &raw).map_err(|e| RetrieveFailure {
                    code: "retrieve-failed",
                    message: e,
                    partial_local_ids: Vec::new(),
                })?;
            total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            if total_bytes > spool_limit_bytes {
                return Err(RetrieveFailure {
                    code: "quota-exceeded",
                    message: "gateway receiver spool limit exceeded during WADO-RS retrieve".into(),
                    partial_local_ids: Vec::new(),
                });
            }
            out.push(RetrievedInstance {
                sop_instance_uid: sop_uid.clone(),
                bytes,
                adapter_local_id: None,
            });
        }
        Ok(out)
    }

    async fn store_object(&self, sop_uid: &str, bytes: &[u8]) -> Result<StoreReceipt, String> {
        let boundary = generate_stow_boundary(bytes);
        let mut body = Vec::with_capacity(bytes.len() + 128);
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Type: application/dicom\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let resp = self
            .apply_auth(
                self.client
                    .post(format!("{}/studies", self.stow_url))
                    .header(
                        CONTENT_TYPE,
                        format!(
                            "multipart/related; type=\"application/dicom\"; boundary={boundary}"
                        ),
                    )
                    .header(ACCEPT, "application/dicom+json")
                    .body(body),
            )
            .send()
            .await;
        match resp {
            Ok(r) => {
                let status = r.status().as_u16();
                match read_bounded_response(r, MAX_PACS_JSON_RESPONSE_BYTES).await {
                    Ok(resp_bytes) => Ok(classify_stow_response(status, &resp_bytes, sop_uid)),
                    Err(e) => {
                        tracing::warn!(%e, status, "STOW-RS response body read failed");
                        Ok(StoreReceipt {
                            outcome: StoreSlotOutcome::Unknown,
                            adapter_operation_id: None,
                            adapter_local_id: None,
                            warning: None,
                            error: Some(
                                "STOW-RS response body read failed (outcome uncertain)".into(),
                            ),
                        })
                    }
                }
            }
            Err(e) => {
                tracing::warn!(error = %e.without_url(), "STOW-RS transport failure");
                Ok(StoreReceipt {
                    outcome: StoreSlotOutcome::Unknown,
                    adapter_operation_id: None,
                    adapter_local_id: None,
                    warning: None,
                    error: Some("STOW-RS transport failure (outcome uncertain)".into()),
                })
            }
        }
    }

    async fn verify_query(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uid: &str,
    ) -> Result<bool, String> {
        let uids = self.series_inventory(study_uid, series_uid).await?;
        Ok(uids.iter().any(|u| u == sop_uid))
    }
}

fn str_field(obj: &Value, key: &str) -> String {
    obj.get(key)
        .and_then(|v| match v {
            Value::String(s) => Some(s.trim().to_string()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

fn dicom_json_str(obj: &Value, tag: &str) -> String {
    obj.get(tag)
        .and_then(|entry| entry.get("Value"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|val| {
            val.as_str()
                .map(|s| s.trim().to_string())
                .or_else(|| {
                    let groups = ["Alphabetic", "Ideographic", "Phonetic"]
                        .map(|key| val.get(key).and_then(Value::as_str).unwrap_or("").trim());
                    groups
                        .iter()
                        .rposition(|s| !s.is_empty())
                        .map(|end| groups[..=end].join("="))
                })
                .or_else(|| val.as_i64().map(|n| n.to_string()))
        })
        .unwrap_or_default()
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'*') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn job_poll_retries_transient_errors_and_reaps_late_receipts() {
        use axum::{
            http::StatusCode,
            routing::{get, post},
            Router,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        let polls = Arc::new(AtomicUsize::new(0));
        let deletes = Arc::new(AtomicUsize::new(0));
        let cancels = Arc::new(AtomicUsize::new(0));
        let p = polls.clone();
        let d = deletes.clone();
        let c = cancels.clone();
        let app = Router::new()
            .route(
                "/jobs/abc",
                get(move || async move {
                    if p.fetch_add(1, Ordering::SeqCst) == 0 {
                        (StatusCode::SERVICE_UNAVAILABLE, "")
                    } else {
                        (StatusCode::OK, r#"{"State":"Success"}"#)
                    }
                })
                .delete(move || async move {
                    d.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }),
            )
            .route(
                "/jobs/abc/cancel",
                post(move || async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    "{}"
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let adapter =
            OrthancAdapter::new(url, None, None, "test".into(), RetrieveMethod::CMove, None)
                .unwrap();
        let job = json!({"ID": "abc"});
        adapter
            .wait_for_job(&job, Duration::from_secs(5), false)
            .await
            .unwrap();
        assert_eq!(polls.load(Ordering::SeqCst), 2);
        assert_eq!(deletes.load(Ordering::SeqCst), 1);
        for retrieval in [true, false] {
            polls.store(0, Ordering::SeqCst);
            assert!(adapter
                .wait_for_job(&job, Duration::from_millis(100), retrieval)
                .await
                .is_err());
            polls.store(1, Ordering::SeqCst);
            adapter.reap_jobs().await;
            assert!(adapter.pending_jobs.lock().unwrap().is_empty());
        }
        assert_eq!(cancels.load(Ordering::SeqCst), 1);
        assert_eq!(deletes.load(Ordering::SeqCst), 3);
        server.abort();
    }

    #[test]
    fn multipart_wado_extraction_and_stow_classification() {
        let dicom_payload = b"DICM_FAKE_PAYLOAD";
        let body = format!(
            "--b123\r\nContent-Type: application/dicom\r\n\r\n{}\r\n--b123--\r\n",
            std::str::from_utf8(dicom_payload).unwrap()
        );
        let extracted = extract_multipart_dicom(
            "multipart/related; type=\"application/dicom\"; boundary=\"b123\"",
            body.as_bytes(),
        )
        .unwrap();
        assert_eq!(extracted, dicom_payload);

        // HTTP 500 -> Unknown (never Rejected)
        assert_eq!(
            classify_stow_response(500, b"", "1.2.3").outcome,
            StoreSlotOutcome::Unknown
        );
        // HTTP 400 -> Rejected
        assert_eq!(
            classify_stow_response(400, b"", "1.2.3").outcome,
            StoreSlotOutcome::Rejected
        );
        // HTTP 202 with WarningReason -> AcceptedWithWarning
        let warn_json = serde_json::to_vec(&json!({
            "00081199": { "Value": [{ "00081155": { "Value": ["1.2.3"] }, "00081196": { "Value": [45056] } }] }
        }))
        .unwrap();
        assert_eq!(
            classify_stow_response(202, &warn_json, "1.2.3").outcome,
            StoreSlotOutcome::AcceptedWithWarning
        );
        // HTTP 200 with HTML login page, empty body, or unrelated SOP -> Unknown (never Accepted)
        assert_eq!(
            classify_stow_response(200, b"<html>Sign in</html>", "1.2.3").outcome,
            StoreSlotOutcome::Unknown
        );
        assert_eq!(
            classify_stow_response(200, b"", "1.2.3").outcome,
            StoreSlotOutcome::Unknown
        );
        assert_eq!(
            classify_stow_response(200, b"{}", "1.2.3").outcome,
            StoreSlotOutcome::Unknown
        );
        // HTTP 200 with FailedSOPSequence lacking UID -> Rejected
        let fail_no_uid = serde_json::to_vec(&json!({
            "00081198": { "Value": [{ "00081197": { "Value": [272] } }] }
        }))
        .unwrap();
        assert_eq!(
            classify_stow_response(200, &fail_no_uid, "1.2.3").outcome,
            StoreSlotOutcome::Rejected
        );
        // HTTP 202 without SOP confirmation -> Unknown
        assert_eq!(
            classify_stow_response(202, b"{}", "1.2.3").outcome,
            StoreSlotOutcome::Unknown
        );
        // HTTP 202 with FailedSOPSequence -> Rejected
        let fail_json = serde_json::to_vec(&json!({
            "00081198": { "Value": [{ "00081155": { "Value": ["1.2.3"] }, "00081197": { "Value": [272] } }] }
        }))
        .unwrap();
        assert_eq!(
            classify_stow_response(202, &fail_json, "1.2.3").outcome,
            StoreSlotOutcome::Rejected
        );
    }
}
