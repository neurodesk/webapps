//! Destination adapters (`find`, `series_inventory`, `retrieve`, `store`,
//! `verify_query`, `delete_local`, `quarantine_unsolicited`) for Orthanc
//! (DIMSE), DICOMweb and an in-memory test backend.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::config::{AdapterConfig, PacsNodeConfig, RetrieveMethod};
use super::dicom::parse_dicom;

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
    pub instance_count: usize,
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
}

/// Shared state for an in-memory remote PACS (used by unit & conformance tests).
#[derive(Debug, Default)]
pub struct MemoryPacs {
    inner: Mutex<MemoryPacsInner>,
}

#[derive(Debug, Default)]
struct MemoryPacsInner {
    /// Remote archive objects keyed by SOPInstanceUID.
    remote: BTreeMap<String, Vec<u8>>,
    /// Private gateway-adapter local copies keyed by local handle.
    local_copies: BTreeMap<String, Vec<u8>>,
    /// Simulated store fault mode.
    store_behavior: MemoryStoreBehavior,
    /// Optional delay per retrieve/store operation (milliseconds).
    delay_ms: u64,
    /// Next synthetic adapter operation ID.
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

    pub async fn find(&self, filters: &SearchFilters) -> Result<Vec<RemoteStudySummary>, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.find(filters).await,
            NodeAdapter::DicomWeb(a) => a.find(filters).await,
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
    ) -> Result<Vec<RetrievedInstance>, String> {
        match self {
            NodeAdapter::Orthanc(a) => {
                a.retrieve_instances(study_uid, series_uid, sop_uids, spool_limit_bytes)
                    .await
            }
            NodeAdapter::DicomWeb(a) => a.retrieve_instances(study_uid, series_uid, sop_uids).await,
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
            NodeAdapter::DicomWeb(a) => a.store_object(bytes).await,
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
            NodeAdapter::Memory(m) => Ok(m.remote_contains(sop_uid)),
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

    /// Removes any instance residing in the private gateway Orthanc whose
    /// `SOPInstanceUID` is not in `allowed_sop_uids`. Returns quarantined UIDs.
    pub async fn quarantine_unsolicited(
        &self,
        allowed_sop_uids: &BTreeSet<String>,
    ) -> Result<Vec<String>, String> {
        match self {
            NodeAdapter::Orthanc(a) => a.quarantine_unsolicited(allowed_sop_uids).await,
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
        // Simple glob matching.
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
                instance_count: 0,
            });
        s_entry.instance_count += 1;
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
) -> Result<Vec<RetrievedInstance>, String> {
    let delay = mem.inner.lock().unwrap().delay_ms;
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    let mut guard = mem.inner.lock().unwrap();
    let mut out = Vec::with_capacity(sop_uids.len());
    let mut spool: u64 = guard.local_copies.values().map(|v| v.len() as u64).sum();
    for uid in sop_uids {
        let bytes = guard.remote.get(uid).cloned().ok_or_else(|| {
            format!("inventory-changed: remote instance {uid} no longer available")
        })?;
        spool = spool.saturating_add(bytes.len() as u64);
        if spool > spool_limit_bytes {
            return Err("quota-exceeded: gateway receiver spool limit exceeded".into());
        }
        guard.next_op += 1;
        let local_id = format!("mem-local-{}", guard.next_op);
        guard.local_copies.insert(local_id.clone(), bytes.clone());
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

    match guard.store_behavior {
        MemoryStoreBehavior::RejectSlot(target) if target == slot => Ok(StoreReceipt {
            outcome: StoreSlotOutcome::Rejected,
            adapter_operation_id: Some(op_id),
            adapter_local_id: Some(local_id),
            warning: None,
            error: Some(format!("simulated destination rejection for slot {slot}")),
        }),
        MemoryStoreBehavior::UnknownSlot(target) if target == slot => Ok(StoreReceipt {
            outcome: StoreSlotOutcome::Unknown,
            adapter_operation_id: Some(op_id),
            adapter_local_id: Some(local_id),
            warning: None,
            error: Some("lost destination acknowledgement".into()),
        }),
        MemoryStoreBehavior::WarnSlot(target) if target == slot => {
            guard.remote.insert(sop_uid.to_string(), bytes.to_vec());
            Ok(StoreReceipt {
                outcome: StoreSlotOutcome::AcceptedWithWarning,
                adapter_operation_id: Some(op_id),
                adapter_local_id: Some(local_id),
                warning: Some("destination coerced optional attribute".into()),
                error: None,
            })
        }
        _ => {
            guard.remote.insert(sop_uid.to_string(), bytes.to_vec());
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
            .map_err(|e| format!("Orthanc GET {path} failed: {e}"))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Orthanc GET {path} body read failed: {e}"))?;
        if !status.is_success() {
            return Err(format!(
                "Orthanc GET {path} returned {status}: {}",
                String::from_utf8_lossy(&bytes)
            ));
        }
        serde_json::from_slice(&bytes).map_err(|e| format!("Orthanc GET {path} invalid JSON: {e}"))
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
            .map_err(|e| format!("Orthanc POST {path} failed: {e}"))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Orthanc POST {path} body read failed: {e}"))?;
        if !status.is_success() {
            return Err(format!(
                "Orthanc POST {path} returned {status}: {}",
                String::from_utf8_lossy(&bytes)
            ));
        }
        if bytes.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_slice(&bytes).map_err(|e| format!("Orthanc POST {path} invalid JSON: {e}"))
    }

    async fn delete_path(&self, path: &str) -> Result<(), String> {
        let resp = self
            .apply_auth(self.client.delete(format!("{}{path}", self.base_url)))
            .send()
            .await
            .map_err(|e| format!("Orthanc DELETE {path} failed: {e}"))?;
        if resp.status().is_success() || resp.status().as_u16() == 404 {
            return Ok(());
        }
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        Err(format!("Orthanc DELETE {path} returned {status}: {text}"))
    }

    async fn run_query(&self, level: &str, query: Value) -> Result<Vec<Value>, String> {
        let created = self
            .post_json(
                &format!("/modalities/{}/query", self.modality),
                &json!({ "Level": level, "Query": query }),
            )
            .await?;
        let qid = created
            .get("ID")
            .and_then(Value::as_str)
            .ok_or_else(|| "Orthanc query response missing ID".to_string())?;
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
            let content = self
                .get_json(&format!("/queries/{qid}/answers/{idx}/content?simplify"))
                .await?;
            answers.push(content);
        }
        let _ = self.delete_path(&format!("/queries/{qid}")).await;
        Ok(answers)
    }

    async fn find(&self, filters: &SearchFilters) -> Result<Vec<RemoteStudySummary>, String> {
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
        let mut studies = Vec::with_capacity(study_answers.len());
        for ans in study_answers {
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
                    .unwrap_or(0);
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
            .ok_or_else(|| "Orthanc /system response missing DicomAet".to_string())
    }

    async fn retrieve_instances(
        &self,
        study_uid: &str,
        series_uid: &str,
        sop_uids: &[String],
        spool_limit_bytes: u64,
    ) -> Result<Vec<RetrievedInstance>, String> {
        if self.spool_bytes().await? > spool_limit_bytes {
            return Err("quota-exceeded: gateway Orthanc receiver spool limit exceeded".into());
        }
        // Issue a series-level query to retrieve via C-MOVE or C-GET.
        let created = self
            .post_json(
                &format!("/modalities/{}/query", self.modality),
                &json!({
                    "Level": "Series",
                    "Query": {
                        "StudyInstanceUID": study_uid,
                        "SeriesInstanceUID": series_uid
                    }
                }),
            )
            .await?;
        let qid = created
            .get("ID")
            .and_then(Value::as_str)
            .ok_or_else(|| "Orthanc retrieve query missing ID".to_string())?;
        let retrieve_body = match self.retrieve_method {
            RetrieveMethod::CMove => {
                let aet = self.target_aet().await?;
                json!({ "TargetAet": aet, "Synchronous": true })
            }
            RetrieveMethod::CGet => {
                json!({ "RetrieveMethod": "C-GET", "Synchronous": true })
            }
        };
        let retrieve_res = self
            .post_json(&format!("/queries/{qid}/retrieve"), &retrieve_body)
            .await;
        let _ = self.delete_path(&format!("/queries/{qid}")).await;
        retrieve_res?;

        if self.spool_bytes().await? > spool_limit_bytes {
            return Err("quota-exceeded: gateway Orthanc receiver spool limit exceeded".into());
        }

        let mut out = Vec::with_capacity(sop_uids.len());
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
                .await?;
            let orthanc_id = found
                .as_array()
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    format!("inventory-changed: expected instance {sop_uid} not received by gateway Orthanc")
                })?
                .to_string();
            let resp = self
                .apply_auth(
                    self.client
                        .get(format!("{}/instances/{orthanc_id}/file", self.base_url)),
                )
                .send()
                .await
                .map_err(|e| format!("Orthanc instance download failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!(
                    "Orthanc instance download returned {}",
                    resp.status()
                ));
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(|e| format!("Orthanc instance body read failed: {e}"))?
                .to_vec();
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
            .map_err(|e| format!("Orthanc local stage upload failed: {e}"))?;
        let status = upload.status();
        let body = upload
            .bytes()
            .await
            .map_err(|e| format!("Orthanc upload response read failed: {e}"))?;
        if !status.is_success() {
            return Err(format!(
                "Orthanc local stage upload returned {status}: {}",
                String::from_utf8_lossy(&body)
            ));
        }
        let parsed: Value = serde_json::from_slice(&body)
            .map_err(|e| format!("invalid Orthanc upload JSON: {e}"))?;
        let local_id = parsed
            .get("ID")
            .and_then(Value::as_str)
            .ok_or_else(|| "Orthanc upload response missing ID".to_string())?
            .to_string();

        // Dispatch asynchronous C-STORE job to the remote modality so we record the job ID.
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
        let job_id = job_val
            .get("ID")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let Some(jid) = job_id.clone() else {
            return Ok(StoreReceipt {
                outcome: StoreSlotOutcome::Unknown,
                adapter_operation_id: None,
                adapter_local_id: Some(local_id),
                warning: None,
                error: Some("Orthanc store response missing job ID".into()),
            });
        };

        for _ in 0..600 {
            let job = match self.get_json(&format!("/jobs/{jid}")).await {
                Ok(j) => j,
                Err(err) => {
                    return Ok(StoreReceipt {
                        outcome: StoreSlotOutcome::Unknown,
                        adapter_operation_id: Some(jid),
                        adapter_local_id: Some(local_id),
                        warning: None,
                        error: Some(err),
                    });
                }
            };
            match job.get("State").and_then(Value::as_str).unwrap_or("") {
                "Success" => {
                    return Ok(StoreReceipt {
                        outcome: StoreSlotOutcome::Accepted,
                        adapter_operation_id: Some(jid),
                        adapter_local_id: Some(local_id),
                        warning: None,
                        error: None,
                    });
                }
                "Failure" => {
                    let msg = job
                        .get("ErrorDescription")
                        .and_then(Value::as_str)
                        .unwrap_or("Orthanc C-STORE job failed")
                        .to_string();
                    return Ok(StoreReceipt {
                        outcome: StoreSlotOutcome::Rejected,
                        adapter_operation_id: Some(jid),
                        adapter_local_id: Some(local_id),
                        warning: None,
                        error: Some(msg),
                    });
                }
                _ => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        Ok(StoreReceipt {
            outcome: StoreSlotOutcome::Unknown,
            adapter_operation_id: Some(jid),
            adapter_local_id: Some(local_id),
            warning: None,
            error: Some("Orthanc C-STORE job timed out".into()),
        })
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
            self.delete_path(&format!("/instances/{id}")).await?;
        }
        Ok(())
    }

    async fn quarantine_unsolicited(
        &self,
        allowed_sop_uids: &BTreeSet<String>,
    ) -> Result<Vec<String>, String> {
        let instances = self
            .get_json("/instances")
            .await?
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut quarantined = Vec::new();
        for item in instances {
            let Some(id) = item.as_str() else { continue };
            let Ok(tags) = self
                .get_json(&format!("/instances/{id}/simplified-tags"))
                .await
            else {
                continue;
            };
            let sop_uid = str_field(&tags, "SOPInstanceUID");
            if !allowed_sop_uids.contains(&sop_uid) {
                self.delete_path(&format!("/instances/{id}")).await?;
                quarantined.push(if sop_uid.is_empty() {
                    id.to_string()
                } else {
                    sop_uid
                });
            }
        }
        Ok(quarantined)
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
            .map_err(|e| format!("QIDO-RS request failed: {e}"))?;
        if resp.status().as_u16() == 204 {
            return Ok(Vec::new());
        }
        let status = resp.status();
        let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("QIDO-RS returned {status}"));
        }
        serde_json::from_slice(&bytes).map_err(|e| format!("invalid QIDO-RS JSON: {e}"))
    }

    async fn find(&self, filters: &SearchFilters) -> Result<Vec<RemoteStudySummary>, String> {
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
        let mut out = Vec::new();
        for item in studies_json {
            let study_uid = dicom_json_str(&item, "0020000D");
            if study_uid.is_empty() {
                continue;
            }
            let series_json = self
                .qido_get(&format!("{}/studies/{study_uid}/series", self.qido_url))
                .await?;
            let series = series_json
                .iter()
                .filter_map(|s| {
                    let suid = dicom_json_str(s, "0020000E");
                    if suid.is_empty() {
                        return None;
                    }
                    Some(RemoteSeriesSummary {
                        series_instance_uid: suid,
                        modality: dicom_json_str(s, "00080060"),
                        series_description: dicom_json_str(s, "0008103E"),
                        series_number: dicom_json_str(s, "00200011").parse().ok(),
                        instance_count: dicom_json_str(s, "00201209").parse().unwrap_or(0),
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
        let items = self
            .qido_get(&format!(
                "{}/studies/{study_uid}/series/{series_uid}/instances",
                self.qido_url
            ))
            .await?;
        let mut uids: Vec<String> = items
            .iter()
            .map(|i| dicom_json_str(i, "00080018"))
            .filter(|u| !u.is_empty())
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
    ) -> Result<Vec<RetrievedInstance>, String> {
        let mut out = Vec::with_capacity(sop_uids.len());
        for sop_uid in sop_uids {
            let url = format!(
                "{}/studies/{study_uid}/series/{series_uid}/instances/{sop_uid}",
                self.wado_url
            );
            let resp = self
                .apply_auth(self.client.get(&url).header(ACCEPT, "application/dicom"))
                .send()
                .await
                .map_err(|e| format!("WADO-RS retrieve failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("WADO-RS returned {}", resp.status()));
            }
            let bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
            out.push(RetrievedInstance {
                sop_instance_uid: sop_uid.clone(),
                bytes,
                adapter_local_id: None,
            });
        }
        Ok(out)
    }

    async fn store_object(&self, bytes: &[u8]) -> Result<StoreReceipt, String> {
        let boundary = "nd-pacs-stow-boundary";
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
            Ok(r) if r.status().as_u16() == 200 => Ok(StoreReceipt {
                outcome: StoreSlotOutcome::Accepted,
                adapter_operation_id: None,
                adapter_local_id: None,
                warning: None,
                error: None,
            }),
            Ok(r) if r.status().as_u16() == 202 => Ok(StoreReceipt {
                outcome: StoreSlotOutcome::AcceptedWithWarning,
                adapter_operation_id: None,
                adapter_local_id: None,
                warning: Some("STOW-RS returned 202 partial/warning".into()),
                error: None,
            }),
            Ok(r) => Ok(StoreReceipt {
                outcome: StoreSlotOutcome::Rejected,
                adapter_operation_id: None,
                adapter_local_id: None,
                warning: None,
                error: Some(format!("STOW-RS returned {}", r.status())),
            }),
            Err(e) => Ok(StoreReceipt {
                outcome: StoreSlotOutcome::Unknown,
                adapter_operation_id: None,
                adapter_local_id: None,
                warning: None,
                error: Some(format!("STOW-RS transport failure: {e}")),
            }),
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
                    val.get("Alphabetic")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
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
