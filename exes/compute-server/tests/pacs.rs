//! End-to-end integration tests for the paired PACS gateway in `neurodesk-compute`.

use std::path::PathBuf;
use std::time::Duration;

use compute_server::config::ServeConfig;
use compute_server::pacs::adapter::{MemoryPacs, MemoryStoreBehavior};
use compute_server::pacs::config::{
    AdapterConfig, AuditPolicy, CleanupPolicy, PacsConfig, PacsLimits, PacsNodeConfig,
    PacsOperation, VerificationMethod,
};
use compute_server::pacs::dicom::{
    SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE, SOP_MR_IMAGE_STORAGE, SOP_SEG_STORAGE,
    TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE,
};
use compute_server::pacs::store::{OwnerGrant, SlotTransferStatus, StudyScope};
use compute_server::server;
use reqwest::StatusCode;
use serde_json::{json, Value};

#[allow(clippy::too_many_arguments)]
fn make_mr(
    patient_id: &str,
    study_uid: &str,
    series_uid: &str,
    sop_uid: &str,
    instance_number: u32,
    z_mm: f64,
    source_sop: Option<&str>,
    private_tag: bool,
) -> Vec<u8> {
    let vr_long: [&[u8; 2]; 12] = [
        b"OB", b"OD", b"OF", b"OL", b"OV", b"OW", b"SQ", b"SV", b"UC", b"UN", b"UR", b"UT",
    ];
    let push = |buf: &mut Vec<u8>, g: u16, e: u16, vr: &[u8; 2], data: &[u8]| {
        buf.extend_from_slice(&g.to_le_bytes());
        buf.extend_from_slice(&e.to_le_bytes());
        buf.extend_from_slice(vr);
        let pad = usize::from(data.len() % 2 == 1);
        let pad_byte = if vr == b"UI" || vr == b"OB" || vr == b"OW" {
            0u8
        } else {
            b' '
        };
        let total = data.len() + pad;
        if vr_long.contains(&vr) {
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&(total as u32).to_le_bytes());
        } else {
            buf.extend_from_slice(&(total as u16).to_le_bytes());
        }
        buf.extend_from_slice(data);
        if pad == 1 {
            buf.push(pad_byte);
        }
    };

    let mut meta = Vec::new();
    push(&mut meta, 0x0002, 0x0001, b"OB", &[0, 1]);
    push(
        &mut meta,
        0x0002,
        0x0002,
        b"UI",
        SOP_MR_IMAGE_STORAGE.as_bytes(),
    );
    push(&mut meta, 0x0002, 0x0003, b"UI", sop_uid.as_bytes());
    push(
        &mut meta,
        0x0002,
        0x0010,
        b"UI",
        TS_EXPLICIT_VR_LE.as_bytes(),
    );
    push(
        &mut meta,
        0x0002,
        0x0012,
        b"UI",
        b"1.2.826.0.1.3680043.10.1",
    );

    let mut out = vec![0u8; 128];
    out.extend_from_slice(b"DICM");
    push(
        &mut out,
        0x0002,
        0x0000,
        b"UL",
        &(meta.len() as u32).to_le_bytes(),
    );
    out.extend_from_slice(&meta);

    push(&mut out, 0x0008, 0x0008, b"CS", b"DERIVED\\PRIMARY");
    push(
        &mut out,
        0x0008,
        0x0016,
        b"UI",
        SOP_MR_IMAGE_STORAGE.as_bytes(),
    );
    push(&mut out, 0x0008, 0x0018, b"UI", sop_uid.as_bytes());
    push(&mut out, 0x0008, 0x0020, b"DA", b"20260101");
    push(&mut out, 0x0008, 0x0050, b"SH", b"ACC001");
    push(&mut out, 0x0008, 0x0060, b"CS", b"MR");
    push(&mut out, 0x0008, 0x1030, b"LO", b"Brain MP2RAGE");
    push(&mut out, 0x0008, 0x103E, b"LO", b"UNI_Images");
    if let Some(src) = source_sop {
        push(&mut out, 0x0008, 0x2111, b"ST", b"Derived T1 map");
        let mut item = Vec::new();
        push(
            &mut item,
            0x0008,
            0x1150,
            b"UI",
            SOP_MR_IMAGE_STORAGE.as_bytes(),
        );
        push(&mut item, 0x0008, 0x1155, b"UI", src.as_bytes());
        let mut seq = Vec::new();
        seq.extend_from_slice(&0xFFFEu16.to_le_bytes());
        seq.extend_from_slice(&0xE000u16.to_le_bytes());
        seq.extend_from_slice(&(item.len() as u32).to_le_bytes());
        seq.extend_from_slice(&item);
        push(&mut out, 0x0008, 0x2112, b"SQ", &seq);
    }
    push(&mut out, 0x0010, 0x0010, b"PN", b"DOE^JANE");
    push(&mut out, 0x0010, 0x0020, b"LO", patient_id.as_bytes());
    push(&mut out, 0x0010, 0x0021, b"LO", b"HOSP");
    push(&mut out, 0x0010, 0x0030, b"DA", b"19800101");
    push(&mut out, 0x0010, 0x0040, b"CS", b"F");
    if private_tag {
        push(&mut out, 0x0019, 0x0010, b"LO", b"PRIVATE_TAG");
    }
    push(&mut out, 0x0020, 0x000D, b"UI", study_uid.as_bytes());
    push(&mut out, 0x0020, 0x000E, b"UI", series_uid.as_bytes());
    push(&mut out, 0x0020, 0x0011, b"IS", b"1");
    push(
        &mut out,
        0x0020,
        0x0013,
        b"IS",
        instance_number.to_string().as_bytes(),
    );
    push(
        &mut out,
        0x0020,
        0x0032,
        b"DS",
        format!("0\\0\\{z_mm:.3}").as_bytes(),
    );
    push(&mut out, 0x0020, 0x0037, b"DS", b"1\\0\\0\\0\\1\\0");
    push(
        &mut out,
        0x0020,
        0x0052,
        b"UI",
        b"1.2.826.0.1.3680043.10.1.99",
    );
    push(&mut out, 0x0028, 0x0002, b"US", &1u16.to_le_bytes());
    push(&mut out, 0x0028, 0x0004, b"CS", b"MONOCHROME2");
    push(&mut out, 0x0028, 0x0010, b"US", &4u16.to_le_bytes());
    push(&mut out, 0x0028, 0x0011, b"US", &4u16.to_le_bytes());
    push(&mut out, 0x0028, 0x0030, b"DS", b"1\\1");
    push(&mut out, 0x0028, 0x0100, b"US", &16u16.to_le_bytes());
    push(&mut out, 0x0028, 0x0101, b"US", &16u16.to_le_bytes());
    push(&mut out, 0x0028, 0x0102, b"US", &15u16.to_le_bytes());
    push(&mut out, 0x0028, 0x0103, b"US", &0u16.to_le_bytes());
    push(&mut out, 0x0028, 0x1052, b"DS", b"0");
    push(&mut out, 0x0028, 0x1053, b"DS", b"1");
    push(&mut out, 0x0028, 0x1054, b"LO", b"ms");
    let pixels: Vec<u8> = (0u16..16)
        .flat_map(|v| (v + instance_number as u16).to_le_bytes())
        .collect();
    push(&mut out, 0x7FE0, 0x0010, b"OW", &pixels);
    out
}

fn pacs_config(revision: &str, owner_bytes: u64, max_instances: usize) -> PacsConfig {
    PacsConfig {
        limits: PacsLimits {
            owner_bytes,
            installation_bytes: owner_bytes * 2,
            max_instances,
            retention_seconds: 3600,
            search_seconds: 300,
            max_search_results: 10,
            receiver_spool_bytes: owner_bytes * 2,
        },
        audit: AuditPolicy {
            enabled: true,
            retention_days: 30,
            include_protected_identifiers: false,
        },
        cleanup: CleanupPolicy {
            enabled: true,
            duplicate_prevention_seconds: 3600,
            allow_protected_delivery_records: true,
        },
        nodes: vec![PacsNodeConfig {
            id: "lab".into(),
            profile_revision: revision.into(),
            destination_identity: "orthanc-lab-1".into(),
            destination_product: None,
            viewer_product: None,
            operations: vec![
                PacsOperation::Search,
                PacsOperation::Retrieve,
                PacsOperation::Store,
            ],
            output_families: vec!["derivedMR".into()],
            verification: vec![VerificationMethod::Query],
            accepted_sop_classes: vec![SOP_MR_IMAGE_STORAGE.into()],
            accepted_transfer_syntaxes: vec![TS_EXPLICIT_VR_LE.into(), TS_IMPLICIT_VR_LE.into()],
            duplicate_policy: "reject".into(),
            coercion_policy: "none".into(),
            allowed_coercions: Vec::new(),
            pixel_tolerance: 1e-3,
            geometry_tolerance_mm: 1e-3,
            adapter: AdapterConfig::Memory {
                name: Some("lab".into()),
            },
        }],
    }
}

fn serve_config(data_dir: PathBuf, single_owner: bool, pacs: PacsConfig) -> ServeConfig {
    let mut cfg = ServeConfig::simulated(data_dir, "pair-secret");
    cfg.single_owner = single_owner;
    cfg.pacs = Some(pacs);
    cfg
}

async fn pair(client: &reqwest::Client, base: &str) -> (String, String) {
    let body: Value = client
        .post(format!("{base}/api/v1/pair"))
        .json(&json!({ "code": "pair-secret" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    (
        body["token"].as_str().unwrap().to_string(),
        body["clientId"].as_str().unwrap().to_string(),
    )
}

fn grant_all(owner: &str, principal: &str) -> OwnerGrant {
    OwnerGrant {
        owner: owner.into(),
        principal: principal.into(),
        node_id: "lab".into(),
        operations: vec![
            PacsOperation::Search,
            PacsOperation::Retrieve,
            PacsOperation::Store,
        ],
        output_families: vec!["derivedMR".into()],
        study_scope: StudyScope {
            allow_all_studies: true,
            ..Default::default()
        },
        granted_at: "2026-12-15T00:00:00Z".into(),
        granted_by: "op".into(),
    }
}

async fn wait_transfer(client: &reqwest::Client, base: &str, tok: &str, tid: &str) -> Value {
    for _ in 0..200 {
        let v: Value = client
            .get(format!("{base}/api/v1/dicom/transfers/{tid}"))
            .bearer_auth(tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let st = v["state"].as_str().unwrap_or("");
        if matches!(
            st,
            "ready" | "paused" | "accepted" | "partial" | "cancelled" | "failed" | "unknown"
        ) {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("transfer {tid} did not settle");
}

fn seed_study(mem: &MemoryPacs, count: usize) -> (String, String, Vec<String>) {
    let study_uid = "1.2.826.0.1.3680043.10.50.1".to_string();
    let series_uid = "1.2.826.0.1.3680043.10.50.2".to_string();
    let mut sops = Vec::with_capacity(count);
    for i in 1..=count {
        let sop = format!("1.2.826.0.1.3680043.10.50.3.{i}");
        mem.insert_remote(make_mr(
            "PAT001",
            &study_uid,
            &series_uid,
            &sop,
            i as u32,
            i as f64,
            None,
            false,
        ))
        .unwrap();
        sops.push(sop);
    }
    (study_uid, series_uid, sops)
}

#[tokio::test]
async fn full_pacs_lifecycle_hundreds_of_instances_and_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 64 * 1024 * 1024, 512),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _series_uid, source_sops) = seed_study(&mem, 120);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    let (other_tok, other_owner) = pair(&client, &base).await;

    // Without a grant, discovery omits `dicom` and routes deny with 403.
    let info_before: Value = client
        .get(format!("{base}/api/v1/info"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(info_before.get("dicom").is_none());

    pacs.grant_owner(grant_all(&owner, "dr-alice")).unwrap();
    pacs.grant_owner(grant_all(&other_owner, "dr-alice"))
        .unwrap();

    // Discovery exposes only public profile metadata (no adapter internals).
    let info: Value = client
        .get(format!("{base}/api/v1/info"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["ownership"], "pairing");
    assert_eq!(info["dicom"]["nodes"][0]["id"], "lab");
    assert_eq!(info["dicom"]["nodes"][0]["profileRevision"], "r1");
    assert!(info["dicom"]["nodes"][0].get("adapter").is_none());

    // Unbounded search rejected.
    let unbounded = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "s-unbounded")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "*" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(unbounded.status(), StatusCode::BAD_REQUEST);

    // Search -> Retrieve 120 instances (well above compute maxFiles=40).
    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "s-1")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let search_id = search["searchId"].as_str().unwrap().to_string();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(search["studies"][0]["series"][0]["instanceCount"], 120);

    let ret_resp: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r-1")
        .json(
            &json!({ "searchId": search_id, "inputs": [{ "role": "uni", "seriesId": series_id }] }),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let retrieval_id = ret_resp["retrievalId"].as_str().unwrap().to_string();
    let ret_tid = ret_resp["transferId"].as_str().unwrap().to_string();

    // Deleting the search leaves the retrieval intact!
    let del_search = client
        .delete(format!("{base}/api/v1/dicom/searches/{search_id}"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap();
    assert_eq!(del_search.status(), StatusCode::ACCEPTED);

    let settled = wait_transfer(&client, &base, &tok, &ret_tid).await;
    assert_eq!(settled["state"], "ready");
    assert_eq!(settled["counts"]["accepted"], 120);

    // Cross-owner retrieval access returns 404.
    let foreign = client
        .get(format!("{base}/api/v1/dicom/retrievals/{retrieval_id}"))
        .bearer_auth(&other_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(foreign.status(), StatusCode::NOT_FOUND);

    let ret_detail: Value = client
        .get(format!("{base}/api/v1/dicom/retrievals/{retrieval_id}"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ret_detail["status"], "ready");
    assert_eq!(
        ret_detail["manifest"]["inputs"][0]["objects"]
            .as_array()
            .unwrap()
            .len(),
        120
    );

    // Export reservation + cross-pairing natural-key duplicate denial (403 without disclosure).
    let export_spec = json!({
        "retrievalId": retrieval_id,
        "nodeId": "lab",
        "profileRevision": "r1",
        "family": "derivedMR",
        "method": { "app": "easy-mp2rage", "version": "0.5.0" },
        "resultDigest": "abc123",
        "mapping": { "spatialReferenceRole": "uni" },
        "objectCount": 120
    });
    let exp: Value = client
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "e-1")
        .json(&export_spec)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let export_id = exp["exportId"].as_str().unwrap().to_string();
    let export_series_uid = exp["seriesInstanceUid"].as_str().unwrap().to_string();
    let slots = exp["slots"].as_array().unwrap();
    assert_eq!(slots.len(), 120);

    // Reject private tag on slot 0.
    let bad_priv = make_mr(
        "PAT001",
        &study_uid,
        &export_series_uid,
        slots[0]["sopInstanceUid"].as_str().unwrap(),
        1,
        1.0,
        Some(&source_sops[0]),
        true,
    );
    let priv_resp = client
        .post(format!("{base}/api/v1/dicom/exports/{export_id}/objects/0"))
        .bearer_auth(&tok)
        .header("Content-Type", "application/dicom")
        .body(bad_priv)
        .send()
        .await
        .unwrap();
    assert_eq!(priv_resp.status(), StatusCode::BAD_REQUEST);

    // Upload all 120 valid derived objects.
    for (idx, slot) in slots.iter().enumerate() {
        let sop = slot["sopInstanceUid"].as_str().unwrap();
        let bytes = make_mr(
            "PAT001",
            &study_uid,
            &export_series_uid,
            sop,
            (idx + 1) as u32,
            (idx + 1) as f64,
            Some(&source_sops[idx]),
            false,
        );
        let up = client
            .post(format!(
                "{base}/api/v1/dicom/exports/{export_id}/objects/{idx}"
            ))
            .bearer_auth(&tok)
            .header("Content-Type", "application/dicom")
            .body(bytes)
            .send()
            .await
            .unwrap();
        assert_eq!(up.status(), StatusCode::OK);
    }

    // Seal + Deliver + Verify.
    let sealed: Value = client
        .post(format!("{base}/api/v1/dicom/exports/{export_id}/seal"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sealed["status"], "sealed");
    let manifest_digest = sealed["manifestDigest"].as_str().unwrap().to_string();

    let xfer: Value = client
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "t-1")
        .json(&json!({
            "exportId": export_id,
            "manifestDigest": manifest_digest,
            "profileRevision": "r1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tid = xfer["transferId"].as_str().unwrap().to_string();

    // Distinct key for the same sealed export returns the SAME transferId!
    let dup_xfer: Value = client
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "t-different-key")
        .json(&json!({
            "exportId": export_id,
            "manifestDigest": manifest_digest,
            "profileRevision": "r1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dup_xfer["transferId"], tid);

    let done = wait_transfer(&client, &base, &tok, &tid).await;
    assert_eq!(done["state"], "accepted");
    assert_eq!(done["counts"]["accepted"], 120);
    assert_eq!(done["verification"]["query"]["complete"], true);

    // Delete export -> persists protected delivery record + purges local adapter copies.
    let del_exp = client
        .delete(format!("{base}/api/v1/dicom/exports/{export_id}"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap();
    assert_eq!(del_exp.status(), StatusCode::ACCEPTED);
    let del_ret = client
        .delete(format!("{base}/api/v1/dicom/retrievals/{retrieval_id}"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap();
    assert_eq!(del_ret.status(), StatusCode::ACCEPTED);
    pacs.run_cleanups().await;
    assert_eq!(mem.local_copy_count(), 0);
    assert_eq!(pacs.protected_deliveries().len(), 1);
    assert_eq!(
        pacs.protected_deliveries()[0].outcome,
        compute_server::pacs::store::TransferState::Accepted
    );

    // Originals remain untouched in remote PACS.
    for sop in &source_sops {
        assert!(mem.remote_contains(sop));
    }

    running.shutdown().await;
}

#[tokio::test]
async fn unknown_receipt_blocks_resend_and_profile_change_pauses_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 16 * 1024 * 1024, 64),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _, source_sops) = seed_study(&mem, 2);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-bob")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "s1")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r1")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await;

    let exp: Value = client
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "e1")
        .json(&json!({
            "retrievalId": ret["retrievalId"],
            "nodeId": "lab",
            "profileRevision": "r1",
            "family": "derivedMR",
            "method": { "app": "easy-mp2rage", "version": "1" },
            "resultDigest": "res-unknown",
            "mapping": { "spatialReferenceRole": "uni" },
            "objectCount": 2
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let export_id = exp["exportId"].as_str().unwrap();
    let series_uid = exp["seriesInstanceUid"].as_str().unwrap();
    for (idx, slot) in exp["slots"].as_array().unwrap().iter().enumerate() {
        let b = make_mr(
            "PAT001",
            &study_uid,
            series_uid,
            slot["sopInstanceUid"].as_str().unwrap(),
            (idx + 1) as u32,
            (idx + 1) as f64,
            Some(&source_sops[idx]),
            false,
        );
        assert_eq!(
            client
                .post(format!(
                    "{base}/api/v1/dicom/exports/{export_id}/objects/{idx}"
                ))
                .bearer_auth(&tok)
                .header("Content-Type", "application/dicom")
                .body(b)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    let sealed: Value = client
        .post(format!("{base}/api/v1/dicom/exports/{export_id}/seal"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Inject unknown receipt on slot 1.
    mem.set_store_behavior(MemoryStoreBehavior::UnknownSlot(1));
    let xfer: Value = client
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "t1")
        .json(&json!({
            "exportId": export_id,
            "manifestDigest": sealed["manifestDigest"],
            "profileRevision": "r1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tid = xfer["transferId"].as_str().unwrap();
    let done = wait_transfer(&client, &base, &tok, tid).await;
    assert_eq!(done["state"], "unknown");
    assert_eq!(done["counts"]["accepted"], 1);
    assert_eq!(done["counts"]["unknown"], 1);

    // Retry while any slot is unknown MUST fail with 409 conflict!
    let retry_unknown = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/retry"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "retry-1")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_unknown.status(), StatusCode::CONFLICT);

    // Operator resolves slot 1 as rejected, then profile revision changes -> retry pauses (409 transfer-paused).
    pacs.record_slot_evidence(
        tid,
        1,
        SlotTransferStatus::Rejected,
        "op",
        "confirmed not stored",
    )
    .unwrap();
    pacs.update_node_profile_revision("lab", "r2").unwrap();
    let retry_paused = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/retry"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "retry-2")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_paused.status(), StatusCode::CONFLICT);
    let err_body: Value = retry_paused.json().await.unwrap();
    assert_eq!(err_body["error"]["code"], "transfer-paused");

    // Operator records immutable revision authorization -> transfer resumes and succeeds!
    mem.set_store_behavior(MemoryStoreBehavior::AcceptAll);
    pacs.authorize_revision(tid, "op", "verified orthanc-lab-1 r2")
        .unwrap();
    let final_snap = wait_transfer(&client, &base, &tok, tid).await;
    assert_eq!(final_snap["state"], "accepted");
    assert_eq!(final_snap["counts"]["accepted"], 2);

    running.shutdown().await;
}

#[tokio::test]
async fn mode_switches_pause_deliveries_and_never_restore_shared_owner_eligibility() {
    let dir = tempfile::tempdir().unwrap();
    // 1. Start in single-owner mode and mint two shared credentials.
    let single = server::start(serve_config(
        dir.path().to_path_buf(),
        true,
        pacs_config("r1", 16 * 1024 * 1024, 64),
    ))
    .await
    .unwrap();
    let client = reqwest::Client::new();
    let (tok_s1, owner_s) = pair(&client, &single.base_url("http")).await;
    let (tok_s2, _) = pair(&client, &single.base_url("http")).await;
    assert_eq!(owner_s, "single-owner");
    assert!(single
        .pacs
        .as_ref()
        .unwrap()
        .grant_owner(grant_all(&owner_s, "p"))
        .is_err());
    single.shutdown().await;

    // 2. Restart in pairing mode: surviving shared credentials stay ineligible even after revoking one.
    let pairing = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 16 * 1024 * 1024, 64),
    ))
    .await
    .unwrap();
    let base = pairing.base_url("http");
    for t in [&tok_s1, &tok_s2] {
        let info: Value = client
            .get(format!("{base}/api/v1/info"))
            .bearer_auth(t)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(info.get("dicom").is_none());
        let resp = client
            .post(format!("{base}/api/v1/dicom/searches"))
            .bearer_auth(t)
            .header("Idempotency-Key", "k")
            .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }
    // Revoke second shared credential -> first STILL cannot gain archive access!
    assert_eq!(
        client
            .delete(format!("{base}/api/v1/session"))
            .bearer_auth(&tok_s2)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert!(pairing
        .pacs
        .as_ref()
        .unwrap()
        .grant_owner(grant_all(&owner_s, "p"))
        .is_err());

    // Fresh isolated pairing needs its own grant, then works.
    let (fresh_tok, fresh_owner) = pair(&client, &base).await;
    assert!(pairing
        .pacs
        .as_ref()
        .unwrap()
        .grant_owner(grant_all(&fresh_owner, "fresh-principal"))
        .is_ok());
    let info: Value = client
        .get(format!("{base}/api/v1/info"))
        .bearer_auth(&fresh_tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["dicom"]["nodes"][0]["id"], "lab");
    pairing.shutdown().await;
}

#[tokio::test]
async fn live_config_reload_no_deadlock_and_operator_socket_enforces_mode_and_revocation() {
    use compute_server::pacs::operator::{self, OperatorRequest};

    let dir = tempfile::tempdir().unwrap();
    let cfg_path = dir.path().join("pacs.json");
    let cfg_v1 = pacs_config("r1", 16 * 1024 * 1024, 64);
    std::fs::write(&cfg_path, serde_json::to_vec_pretty(&cfg_v1).unwrap()).unwrap();

    let mut sc = serve_config(dir.path().to_path_buf(), false, cfg_v1);
    sc.pacs_config_path = Some(cfg_path.clone());
    let running = server::start(sc).await.unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (_study_uid, _, _sops) = seed_study(&mem, 2);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;

    // Grant via live operator.sock!
    let grant_resp = operator::try_send(
        dir.path(),
        &OperatorRequest::Grant {
            grant: grant_all(&owner, "dr-live"),
        },
    )
    .await
    .unwrap()
    .expect("live operator socket must answer");
    assert!(grant_resp.ok);

    // Search works on r1.
    let search_resp = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "live-s1")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(search_resp.status(), StatusCode::CREATED);

    // Update pacs.json on disk to revision r2 + new memory adapter name ("lab-v2") -> live reload MUST NOT deadlock!
    let mut cfg_v2 = pacs_config("r2", 16 * 1024 * 1024, 64);
    cfg_v2.nodes[0].adapter = AdapterConfig::Memory {
        name: Some("lab-v2".into()),
    };
    std::fs::write(&cfg_path, serde_json::to_vec_pretty(&cfg_v2).unwrap()).unwrap();

    let info: Value = tokio::time::timeout(
        Duration::from_secs(5),
        client
            .get(format!("{base}/api/v1/info"))
            .bearer_auth(&tok)
            .send(),
    )
    .await
    .expect("live reload must not deadlock")
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(info["dicom"]["nodes"][0]["profileRevision"], "r2");

    // Rebuilt adapter points at fresh empty "lab-v2" backend, so r2 search returns 0 studies!
    let search_v2: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "live-s2")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r2", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search_v2["studies"].as_array().unwrap().len(), 0);

    // Live RevokeOwner over operator.sock immediately invalidates live token AND scrubs PHI from state.json!
    let rev_resp = operator::try_send(
        dir.path(),
        &OperatorRequest::RevokeOwner {
            owner: owner.clone(),
            operator: "sec-ops".into(),
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert!(rev_resp.ok);

    let after_revoke = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "live-s3")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r2", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(after_revoke.status(), StatusCode::UNAUTHORIZED);

    let state_text = std::fs::read_to_string(dir.path().join("pacs/state.json")).unwrap();
    assert!(
        !state_text.contains("PAT001") && !state_text.contains("DOE^JANE"),
        "PHI must be scrubbed from state.json after revocation"
    );

    running.shutdown().await;

    // Single-owner server MUST refuse live operator.sock Grant!
    let single_dir = tempfile::tempdir().unwrap();
    let single = server::start(serve_config(
        single_dir.path().to_path_buf(),
        true,
        pacs_config("r1", 16 * 1024 * 1024, 64),
    ))
    .await
    .unwrap();
    let (_stok, sowner) = pair(&client, &single.base_url("http")).await;
    let denied = operator::try_send(
        single_dir.path(),
        &OperatorRequest::Grant {
            grant: grant_all(&sowner, "dr-single"),
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!denied.ok);
    single.shutdown().await;
}

#[tokio::test]
async fn retry_while_sending_conflicts_and_narrowed_scope_blocks_old_handles_and_strict_derived_mr()
{
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 16 * 1024 * 1024, 64),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _, source_sops) = seed_study(&mem, 2);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-alice")).unwrap();

    // Malformed JSON and non-integer slot must return v1 JSON error envelope!
    let bad_json = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "bad-json")
        .header("Content-Type", "application/json")
        .body("{not-json")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_json.status(), StatusCode::BAD_REQUEST);
    let bad_json_body: Value = bad_json.json().await.unwrap();
    assert_eq!(bad_json_body["error"]["code"], "invalid-spec");

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "s1")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r1")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ret_id = ret["retrievalId"].as_str().unwrap();
    wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await;

    let ret_detail: Value = client
        .get(format!("{base}/api/v1/dicom/retrievals/{ret_id}"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let obj0_id = ret_detail["manifest"]["inputs"][0]["objects"][0]["objectId"]
        .as_str()
        .unwrap();

    // Narrow grant study_scope to PAT999 -> existing retrieval manifest & instance bytes MUST return 403!
    let mut narrowed = grant_all(&owner, "dr-alice");
    narrowed.study_scope = StudyScope {
        allow_all_studies: false,
        patient_ids: vec!["PAT999".into()],
        study_instance_uids: vec![],
        modalities: vec![],
    };
    pacs.grant_owner(narrowed).unwrap();
    assert_eq!(
        client
            .get(format!("{base}/api/v1/dicom/retrievals/{ret_id}"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .get(format!(
                "{base}/api/v1/dicom/retrievals/{ret_id}/instances/{obj0_id}"
            ))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Restore grant.
    pacs.grant_owner(grant_all(&owner, "dr-alice")).unwrap();

    // Reserve export and verify bad slot index returns JSON error envelope.
    let exp: Value = client
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "e1")
        .json(&json!({
            "retrievalId": ret_id,
            "nodeId": "lab",
            "profileRevision": "r1",
            "family": "derivedMR",
            "method": { "app": "easy-mp2rage", "version": "1" },
            "resultDigest": "res-strict",
            "mapping": { "spatialReferenceRole": "uni" },
            "objectCount": 2
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let export_id = exp["exportId"].as_str().unwrap();
    let series_uid = exp["seriesInstanceUid"].as_str().unwrap();

    let bad_slot = client
        .post(format!(
            "{base}/api/v1/dicom/exports/{export_id}/objects/not-a-number"
        ))
        .bearer_auth(&tok)
        .header("Content-Type", "application/dicom")
        .body(vec![1u8, 2, 3])
        .send()
        .await
        .unwrap();
    assert_eq!(bad_slot.status(), StatusCode::BAD_REQUEST);
    let bad_slot_body: Value = bad_slot.json().await.unwrap();
    assert_eq!(bad_slot_body["error"]["code"], "invalid-spec");

    // Wrong geometry (z_mm = 999.0 instead of 0.0) MUST be rejected!
    let wrong_geom = make_mr(
        "PAT001",
        &study_uid,
        series_uid,
        exp["slots"][0]["sopInstanceUid"].as_str().unwrap(),
        1,
        999.0,
        Some(&source_sops[0]),
        false,
    );
    assert_eq!(
        client
            .post(format!("{base}/api/v1/dicom/exports/{export_id}/objects/0"))
            .bearer_auth(&tok)
            .header("Content-Type", "application/dicom")
            .body(wrong_geom)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Upload valid derived objects & seal.
    for (idx, slot) in exp["slots"].as_array().unwrap().iter().enumerate() {
        let b = make_mr(
            "PAT001",
            &study_uid,
            series_uid,
            slot["sopInstanceUid"].as_str().unwrap(),
            (idx + 1) as u32,
            (idx + 1) as f64,
            Some(&source_sops[idx]),
            false,
        );
        assert_eq!(
            client
                .post(format!(
                    "{base}/api/v1/dicom/exports/{export_id}/objects/{idx}"
                ))
                .bearer_auth(&tok)
                .header("Content-Type", "application/dicom")
                .body(b)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    let sealed: Value = client
        .post(format!("{base}/api/v1/dicom/exports/{export_id}/seal"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Slow down store so transfer stays in `sending`; retry while active MUST return 409 conflict!
    mem.set_delay_ms(180);
    let xfer: Value = client
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "t-active")
        .json(&json!({
            "exportId": export_id,
            "manifestDigest": sealed["manifestDigest"],
            "profileRevision": "r1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tid = xfer["transferId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    let retry_active = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/retry"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "retry-while-sending")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_active.status(), StatusCode::CONFLICT);

    let done = wait_transfer(&client, &base, &tok, tid).await;
    assert_eq!(done["state"], "accepted");
    assert_eq!(done["counts"]["accepted"], 2);
    running.shutdown().await;
}

#[tokio::test]
async fn concurrent_cleanups_preserve_shared_blobs_and_multinode_quarantine_isolates_peers() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = pacs_config("r1", 16 * 1024 * 1024, 64);
    let mut node_b = cfg.nodes[0].clone();
    node_b.id = "lab-b".into();
    node_b.destination_identity = "orthanc-lab-2".into();
    // Both nodes share the same local store ("lab").
    cfg.nodes.push(node_b);

    let running = server::start(serve_config(dir.path().to_path_buf(), false, cfg))
        .await
        .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (_study_uid, _, source_sops) = seed_study(&mem, 1);

    let client = reqwest::Client::new();
    let (tok_a, owner_a) = pair(&client, &base).await;
    let (tok_b, owner_b) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner_a, "dr-a")).unwrap();
    let mut gb = grant_all(&owner_b, "dr-b");
    gb.node_id = "lab-b".into();
    pacs.grant_owner(gb).unwrap();

    // Both owners retrieve the same SOP on two different nodes sharing the same local store.
    let retrieve_for = |tok: String, node_id: String, k: String| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let s: Value = client
                .post(format!("{base}/api/v1/dicom/searches"))
                .bearer_auth(&tok)
                .header("Idempotency-Key", format!("s-{k}"))
                .json(&json!({ "nodeId": node_id, "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let sid = s["studies"][0]["series"][0]["seriesId"].as_str().unwrap();
            let r: Value = client
                .post(format!("{base}/api/v1/dicom/retrievals"))
                .bearer_auth(&tok)
                .header("Idempotency-Key", format!("r-{k}"))
                .json(&json!({ "searchId": s["searchId"], "inputs": [{ "role": "uni", "seriesId": sid }] }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            wait_transfer(&client, &base, &tok, r["transferId"].as_str().unwrap()).await;
            r["retrievalId"].as_str().unwrap().to_string()
        }
    };

    let ret_a = retrieve_for(tok_a.clone(), "lab".into(), "a".into()).await;
    let ret_b = retrieve_for(tok_b.clone(), "lab-b".into(), "b".into()).await;

    // Owner A deletes its retrieval and triggers two concurrent cleanups -> Owner B's blob MUST survive!
    assert_eq!(
        client
            .delete(format!("{base}/api/v1/dicom/retrievals/{ret_a}"))
            .bearer_auth(&tok_a)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    tokio::join!(pacs.run_cleanups(), pacs.run_cleanups());

    let detail_b: Value = client
        .get(format!("{base}/api/v1/dicom/retrievals/{ret_b}"))
        .bearer_auth(&tok_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let obj_b = detail_b["manifest"]["inputs"][0]["objects"][0]["objectId"]
        .as_str()
        .unwrap();
    let dl_b = client
        .get(format!(
            "{base}/api/v1/dicom/retrievals/{ret_b}/instances/{obj_b}"
        ))
        .bearer_auth(&tok_b)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_b.status(), StatusCode::OK);
    let bytes_b = dl_b.bytes().await.unwrap();
    assert_eq!(
        bytes_b.as_ref(),
        mem.remote_bytes(&source_sops[0]).unwrap().as_slice()
    );
    assert_eq!(mem.local_copy_count(), 1);

    running.shutdown().await;
}

#[tokio::test]
async fn round2_regressions_multiseries_retry_long_datadir_search_replay_duplicate_plane_and_offline_cli(
) {
    use compute_server::auth::{SessionPolicy, Sessions, SESSION_IDLE};
    use compute_server::pacs::operator::{self, OperatorRequest};
    use compute_server::pacs::store::PacsStore;
    use std::sync::Arc;

    // 1. Long data-dir path (>120 chars) starts cleanly BOTH without PACS AND with PACS enabled!
    let base_tmp = tempfile::tempdir().unwrap();
    let long_dir = base_tmp
        .path()
        .join("very-long-hpc-scratch-directory-segment-0123456789")
        .join("another-very-long-nested-segment-abcdefghijklmnopqrstuvwxyz-0123456789");
    let no_pacs_cfg = ServeConfig {
        pacs: None,
        ..serve_config(
            long_dir.join("no-pacs"),
            false,
            pacs_config("r1", 8 * 1024 * 1024, 64),
        )
    };
    let no_pacs_srv = server::start(no_pacs_cfg).await.unwrap();
    no_pacs_srv.shutdown().await;

    let long_pacs_dir = long_dir.join("with-pacs");
    let cfg_path = long_pacs_dir.join("pacs.json");
    std::fs::create_dir_all(&long_pacs_dir).unwrap();
    let cfg_r1 = pacs_config("r1", 16 * 1024 * 1024, 64);
    std::fs::write(&cfg_path, serde_json::to_vec_pretty(&cfg_r1).unwrap()).unwrap();
    let mut sc = serve_config(long_pacs_dir.clone(), false, cfg_r1);
    sc.pacs_config_path = Some(cfg_path.clone());
    let running = server::start(sc).await.unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();

    // Seed a 2-series study for PAT001 + a second study for PAT002 (both DOE^JANE).
    let study1 = "1.2.826.0.1.3680043.10.60.1";
    let ser1 = "1.2.826.0.1.3680043.10.60.2";
    let ser2 = "1.2.826.0.1.3680043.10.60.3";
    let s1_sops = [format!("{ser1}.1"), format!("{ser1}.2")];
    let s2_sops = [format!("{ser2}.1"), format!("{ser2}.2")];
    for (i, sop) in s1_sops.iter().enumerate() {
        mem.insert_remote(make_mr(
            "PAT001",
            study1,
            ser1,
            sop,
            (i + 1) as u32,
            (i + 1) as f64,
            None,
            false,
        ))
        .unwrap();
    }
    let s2_bytes: Vec<Vec<u8>> = s2_sops
        .iter()
        .enumerate()
        .map(|(i, sop)| {
            make_mr(
                "PAT001",
                study1,
                ser2,
                sop,
                (i + 1) as u32,
                (i + 1) as f64,
                None,
                false,
            )
        })
        .collect();
    for b in &s2_bytes {
        mem.insert_remote(b.clone()).unwrap();
    }
    mem.insert_remote(make_mr(
        "PAT002",
        "1.2.826.0.1.3680043.10.61.1",
        "1.2.826.0.1.3680043.10.61.2",
        "1.2.826.0.1.3680043.10.61.3.1",
        1,
        1.0,
        None,
        false,
    ))
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_a, owner_a) = pair(&client, &base).await;
    let (tok_b, owner_b) = pair(&client, &base).await;
    let gr = operator::try_send(
        &long_pacs_dir,
        &OperatorRequest::Grant {
            grant: grant_all(&owner_a, "dr-a"),
        },
    )
    .await
    .unwrap()
    .expect("short-path operator socket must answer");
    assert!(gr.ok);
    pacs.grant_owner(grant_all(&owner_b, "dr-b")).unwrap();

    // 2. Search replay after narrowing grant MUST NOT return excluded patient!
    let search_all: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok_a)
        .header("Idempotency-Key", "replay-narrow")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientName": "DOE*" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search_all["studies"].as_array().unwrap().len(), 2);

    let mut narrow = grant_all(&owner_a, "dr-a");
    narrow.study_scope = StudyScope {
        allow_all_studies: false,
        patient_ids: vec!["PAT001".into()],
        study_instance_uids: vec![],
        modalities: vec![],
    };
    pacs.grant_owner(narrow).unwrap();
    let search_replayed: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok_a)
        .header("Idempotency-Key", "replay-narrow")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientName": "DOE*" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let replay_studies = search_replayed["studies"].as_array().unwrap();
    assert_eq!(replay_studies.len(), 1);
    assert_eq!(replay_studies[0]["reviewMetadata"]["patientId"], "PAT001");

    // 3. Multi-series partial failure then retry with two owners sharing the same study!
    let search_b: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok_b)
        .header("Idempotency-Key", "sb-1")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let b_series = search_b["studies"][0]["series"].as_array().unwrap();
    let b_s1 = b_series
        .iter()
        .find(|s| s["seriesInstanceUid"] == ser1)
        .unwrap()["seriesId"]
        .as_str()
        .unwrap();
    let b_s2 = b_series
        .iter()
        .find(|s| s["seriesInstanceUid"] == ser2)
        .unwrap()["seriesId"]
        .as_str()
        .unwrap();
    let ret_b: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok_b)
        .header("Idempotency-Key", "rb-1")
        .json(&json!({ "searchId": search_b["searchId"], "inputs": [{ "role": "r1", "seriesId": b_s1 }, { "role": "r2", "seriesId": b_s2 }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ret_b_id = ret_b["retrievalId"].as_str().unwrap();
    wait_transfer(
        &client,
        &base,
        &tok_b,
        ret_b["transferId"].as_str().unwrap(),
    )
    .await;

    let a_series = replay_studies[0]["series"].as_array().unwrap();
    let a_s1 = a_series
        .iter()
        .find(|s| s["seriesInstanceUid"] == ser1)
        .unwrap()["seriesId"]
        .as_str()
        .unwrap();
    let a_s2 = a_series
        .iter()
        .find(|s| s["seriesInstanceUid"] == ser2)
        .unwrap()["seriesId"]
        .as_str()
        .unwrap();
    mem.set_delay_ms(80);
    let ret_a: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok_a)
        .header("Idempotency-Key", "ra-1")
        .json(&json!({ "searchId": search_replayed["searchId"], "inputs": [{ "role": "r1", "seriesId": a_s1 }, { "role": "r2", "seriesId": a_s2 }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ret_a_id = ret_a["retrievalId"].as_str().unwrap();
    let ret_a_tid = ret_a["transferId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    mem.remove_remote(&s2_sops[1]);
    let failed_a = wait_transfer(&client, &base, &tok_a, ret_a_tid).await;
    assert_eq!(failed_a["state"], "failed");
    pacs.run_cleanups().await;

    mem.set_delay_ms(0);
    mem.insert_remote(s2_bytes[1].clone()).unwrap();
    let retry_a = client
        .post(format!("{base}/api/v1/dicom/transfers/{ret_a_tid}/retry"))
        .bearer_auth(&tok_a)
        .header("Idempotency-Key", "ra-retry")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_a.status(), StatusCode::ACCEPTED);
    let ready_a = wait_transfer(&client, &base, &tok_a, ret_a_tid).await;
    assert_eq!(ready_a["state"], "ready");

    let det_a: Value = client
        .get(format!("{base}/api/v1/dicom/retrievals/{ret_a_id}"))
        .bearer_auth(&tok_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for inp in det_a["manifest"]["inputs"].as_array().unwrap() {
        for obj in inp["objects"].as_array().unwrap() {
            let oid = obj["objectId"].as_str().unwrap();
            assert_eq!(
                client
                    .get(format!(
                        "{base}/api/v1/dicom/retrievals/{ret_a_id}/instances/{oid}"
                    ))
                    .bearer_auth(&tok_a)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
    }

    // 4. Duplicate spatial plane at seal MUST be rejected!
    let exp_dup: Value = client
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&tok_a)
        .header("Idempotency-Key", "exp-dup-plane")
        .json(&json!({
            "retrievalId": ret_a_id,
            "nodeId": "lab",
            "profileRevision": "r1",
            "family": "derivedMR",
            "method": { "app": "easy-mp2rage", "version": "1" },
            "resultDigest": "res-dup-plane",
            "mapping": { "spatialReferenceRole": "r1" },
            "objectCount": 2
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let exp_dup_id = exp_dup["exportId"].as_str().unwrap();
    let exp_dup_ser = exp_dup["seriesInstanceUid"].as_str().unwrap();
    for idx in 0..2 {
        let b = make_mr(
            "PAT001",
            study1,
            exp_dup_ser,
            exp_dup["slots"][idx]["sopInstanceUid"].as_str().unwrap(),
            (idx + 1) as u32,
            1.0,
            Some(&s1_sops[0]),
            false,
        );
        assert_eq!(
            client
                .post(format!(
                    "{base}/api/v1/dicom/exports/{exp_dup_id}/objects/{idx}"
                ))
                .bearer_auth(&tok_a)
                .header("Content-Type", "application/dicom")
                .body(b)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    let seal_dup = client
        .post(format!("{base}/api/v1/dicom/exports/{exp_dup_id}/seal"))
        .bearer_auth(&tok_a)
        .send()
        .await
        .unwrap();
    assert_eq!(seal_dup.status(), StatusCode::BAD_REQUEST);

    // Delete Owner A's retrieval -> Owner B's 4 objects MUST ALL remain downloadable (200)!
    assert_eq!(
        client
            .delete(format!("{base}/api/v1/dicom/retrievals/{ret_a_id}"))
            .bearer_auth(&tok_a)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    pacs.run_cleanups().await;

    let det_b: Value = client
        .get(format!("{base}/api/v1/dicom/retrievals/{ret_b_id}"))
        .bearer_auth(&tok_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for inp in det_b["manifest"]["inputs"].as_array().unwrap() {
        for obj in inp["objects"].as_array().unwrap() {
            let oid = obj["objectId"].as_str().unwrap();
            assert_eq!(
                client
                    .get(format!(
                        "{base}/api/v1/dicom/retrievals/{ret_b_id}/instances/{oid}"
                    ))
                    .bearer_auth(&tok_b)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
    }

    // 5. Offline open_offline MUST NOT start workers or auto-resume deliveries; startup orphan blob sweep deletes untracked blobs!
    running.shutdown().await;
    let orphan_blob = long_pacs_dir.join("pacs/blobs/orphan_untracked_blob_hash");
    std::fs::write(&orphan_blob, b"orphaned patient bytes").unwrap();

    let sessions_offline = Arc::new(
        Sessions::load(
            &long_pacs_dir,
            SessionPolicy {
                single_owner: false,
                idle: SESSION_IDLE,
            },
        )
        .unwrap(),
    );
    let offline_store = PacsStore::open_offline(
        &long_pacs_dir,
        pacs_config("r1", 16 * 1024 * 1024, 64),
        Some(cfg_path.clone()),
        sessions_offline,
    )
    .unwrap();
    // open_offline does not touch blobs or run workers!
    assert!(orphan_blob.exists());
    let _ = offline_store.list_all_transfers();
    offline_store.shutdown();

    // Live restart reconciles & sweeps orphan blobs cleanly!
    let restarted = server::start(serve_config(
        long_pacs_dir.clone(),
        false,
        pacs_config("r1", 16 * 1024 * 1024, 64),
    ))
    .await
    .unwrap();
    restarted.pacs.as_ref().unwrap().run_cleanups().await;
    assert!(
        !orphan_blob.exists(),
        "startup orphan blob sweep must delete untracked blobs"
    );
    restarted.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_cancel_single_series_during_commit_settles_and_allows_retry() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 256 * 1024 * 1024, 4096),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    seed_study(&mem, 120);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-cancel")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-cancel-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();

    mem.set_delay_ms(40);
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-cancel-r")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tid = ret["transferId"].as_str().unwrap().to_string();

    tokio::time::sleep(Duration::from_millis(20)).await;
    let cancel_resp = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/cancel"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap();
    assert_eq!(cancel_resp.status(), StatusCode::OK);

    let settled = wait_transfer(&client, &base, &tok, &tid).await;
    assert_eq!(
        settled["state"], "cancelled",
        "single-series retrieval cancelled mid-flight must settle to cancelled, got {settled}"
    );
    mem.set_delay_ms(0);
    pacs.run_cleanups().await;
    assert_eq!(
        std::fs::read_dir(dir.path().join("pacs/blobs"))
            .unwrap()
            .count(),
        0,
        "cancelled retrieval must leave zero blobs on disk"
    );

    // Retry must succeed after cancellation settles.
    let retry_resp = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/retry"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-cancel-retry")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_resp.status(), StatusCode::ACCEPTED);
    let retried = wait_transfer(&client, &base, &tok, &tid).await;
    assert_eq!(retried["state"], "ready");

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_delete_during_retrieval_commit_leaves_zero_leaks() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 256 * 1024 * 1024, 4096),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    seed_study(&mem, 120);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-del")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-del-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();

    for i in 0..4u64 {
        mem.set_delay_ms(30);
        let ret: Value = client
            .post(format!("{base}/api/v1/dicom/retrievals"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-del-r-{i}"))
            .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let rid = ret["retrievalId"].as_str().unwrap().to_string();
        tokio::time::sleep(Duration::from_millis(10 + i * 8)).await;
        let del = client
            .delete(format!("{base}/api/v1/dicom/retrievals/{rid}"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap();
        assert_eq!(del.status(), StatusCode::ACCEPTED);
        mem.set_delay_ms(0);
        tokio::time::sleep(Duration::from_millis(80)).await;
        pacs.sweep_expired().await;
        pacs.run_cleanups().await;

        let st: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("pacs/state.json")).unwrap())
                .unwrap();
        assert_eq!(st["retrievals"].as_object().unwrap().len(), 0);
        assert_eq!(
            st["blobRefs"].as_object().unwrap().len(),
            0,
            "iter {i}: leaked blobRefs"
        );
        assert_eq!(
            st["pendingCleanups"].as_array().unwrap().len(),
            0,
            "iter {i}: leftover pendingCleanups"
        );
        assert_eq!(
            st["pendingUnlinks"].as_array().unwrap().len(),
            0,
            "iter {i}: leftover pendingUnlinks"
        );
        assert_eq!(
            std::fs::read_dir(dir.path().join("pacs/blobs"))
                .unwrap()
                .count(),
            0,
            "iter {i}: leaked blob files on disk"
        );
        assert_eq!(
            mem.local_copy_count(),
            0,
            "iter {i}: leaked adapter local copies"
        );
    }

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_shared_blob_cleanup_race_preserves_all_files() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 256 * 1024 * 1024, 4096),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    seed_study(&mem, 120);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-race")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-race-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();

    for i in 0..8u64 {
        let r1: Value = client
            .post(format!("{base}/api/v1/dicom/retrievals"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-race-a-{i}"))
            .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let r1_id = r1["retrievalId"].as_str().unwrap().to_string();
        assert_eq!(
            wait_transfer(&client, &base, &tok, r1["transferId"].as_str().unwrap()).await["state"],
            "ready"
        );

        mem.set_delay_ms(30);
        let r2: Value = client
            .post(format!("{base}/api/v1/dicom/retrievals"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-race-b-{i}"))
            .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let r2_id = r2["retrievalId"].as_str().unwrap().to_string();

        tokio::time::sleep(Duration::from_millis(25 + i * 3)).await;
        assert_eq!(
            client
                .delete(format!("{base}/api/v1/dicom/retrievals/{r1_id}"))
                .bearer_auth(&tok)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::ACCEPTED
        );

        let v2 = wait_transfer(&client, &base, &tok, r2["transferId"].as_str().unwrap()).await;
        mem.set_delay_ms(0);
        assert_eq!(v2["state"], "ready");
        pacs.run_cleanups().await;

        let det: Value = client
            .get(format!("{base}/api/v1/dicom/retrievals/{r2_id}"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let objs = det["manifest"]["inputs"][0]["objects"].as_array().unwrap();
        assert_eq!(objs.len(), 120);
        for o in objs {
            let hash = o["sha256"].as_str().unwrap();
            assert!(
                dir.path().join("pacs/blobs").join(hash).exists(),
                "iter {i}: shared blob {hash} missing after concurrent cleanup"
            );
        }
        let first_oid = objs[0]["objectId"].as_str().unwrap();
        assert_eq!(
            client
                .get(format!(
                    "{base}/api/v1/dicom/retrievals/{r2_id}/instances/{first_oid}"
                ))
                .bearer_auth(&tok)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );

        assert_eq!(
            client
                .delete(format!("{base}/api/v1/dicom/retrievals/{r2_id}"))
                .bearer_auth(&tok)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::ACCEPTED
        );
        pacs.run_cleanups().await;
    }

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_concurrent_transfer_create_returns_single_transfer() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 64 * 1024 * 1024, 512),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _, sops) = seed_study(&mem, 2);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-conc")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-conc-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-conc-r")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rid = ret["retrievalId"].as_str().unwrap().to_string();
    assert_eq!(
        wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await["state"],
        "ready"
    );

    for i in 0..10 {
        let exp: Value = client
            .post(format!("{base}/api/v1/dicom/exports"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-conc-e-{i}"))
            .json(&json!({
                "retrievalId": rid,
                "nodeId": "lab",
                "profileRevision": "r1",
                "family": "derivedMR",
                "method": { "app": "r3" },
                "resultDigest": format!("conc-{i}"),
                "mapping": { "spatialReferenceRole": "uni" },
                "objectCount": 2
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let eid = exp["exportId"].as_str().unwrap().to_string();
        let ser = exp["seriesInstanceUid"].as_str().unwrap();
        for idx in 0..2 {
            let b = make_mr(
                "PAT001",
                &study_uid,
                ser,
                exp["slots"][idx]["sopInstanceUid"].as_str().unwrap(),
                (idx + 1) as u32,
                (idx + 1) as f64,
                Some(&sops[idx]),
                false,
            );
            assert_eq!(
                client
                    .post(format!("{base}/api/v1/dicom/exports/{eid}/objects/{idx}"))
                    .bearer_auth(&tok)
                    .header("Content-Type", "application/dicom")
                    .body(b)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
        let sealed: Value = client
            .post(format!("{base}/api/v1/dicom/exports/{eid}/seal"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let body = json!({
            "exportId": eid,
            "manifestDigest": sealed["manifestDigest"],
            "profileRevision": "r1"
        });
        let req1 = client
            .post(format!("{base}/api/v1/dicom/transfers"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-conc-t1-{i}"))
            .json(&body)
            .send();
        let req2 = client
            .post(format!("{base}/api/v1/dicom/transfers"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-conc-t2-{i}"))
            .json(&body)
            .send();
        let (r1, r2) = tokio::join!(req1, req2);
        let r1 = r1.unwrap();
        let r2 = r2.unwrap();
        assert_eq!(r1.status(), StatusCode::ACCEPTED);
        assert_eq!(r2.status(), StatusCode::ACCEPTED);
        let j1: Value = r1.json().await.unwrap();
        let j2: Value = r2.json().await.unwrap();
        assert_eq!(
            j1["transferId"], j2["transferId"],
            "iter {i}: concurrent POST /transfers with distinct keys must return a single transferId"
        );
        let done = wait_transfer(&client, &base, &tok, j1["transferId"].as_str().unwrap()).await;
        assert_eq!(done["state"], "accepted");
    }

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_delete_export_during_seal_never_poisons_gateway() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 64 * 1024 * 1024, 512),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _, sops) = seed_study(&mem, 12);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-seal")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-seal-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-seal-r")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rid = ret["retrievalId"].as_str().unwrap().to_string();
    assert_eq!(
        wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await["state"],
        "ready"
    );

    for i in 0..25u64 {
        let exp: Value = client
            .post(format!("{base}/api/v1/dicom/exports"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-seal-e-{i}"))
            .json(&json!({
                "retrievalId": rid,
                "nodeId": "lab",
                "profileRevision": "r1",
                "family": "derivedMR",
                "method": { "app": "r3" },
                "resultDigest": format!("seal-{i}"),
                "mapping": { "spatialReferenceRole": "uni" },
                "objectCount": 10
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let eid = exp["exportId"].as_str().unwrap().to_string();
        let ser = exp["seriesInstanceUid"].as_str().unwrap();
        for idx in 0..10 {
            let b = make_mr(
                "PAT001",
                &study_uid,
                ser,
                exp["slots"][idx]["sopInstanceUid"].as_str().unwrap(),
                (idx + 1) as u32,
                (idx + 1) as f64,
                Some(&sops[idx]),
                false,
            );
            assert_eq!(
                client
                    .post(format!("{base}/api/v1/dicom/exports/{eid}/objects/{idx}"))
                    .bearer_auth(&tok)
                    .header("Content-Type", "application/dicom")
                    .body(b)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }

        let seal_handle = tokio::spawn(
            client
                .post(format!("{base}/api/v1/dicom/exports/{eid}/seal"))
                .bearer_auth(&tok)
                .send(),
        );
        tokio::time::sleep(Duration::from_micros(200 + i * 150)).await;
        let _ = client
            .delete(format!("{base}/api/v1/dicom/exports/{eid}"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap();
        let seal_res = seal_handle.await.unwrap().unwrap();
        assert!(
            matches!(seal_res.status(), StatusCode::OK | StatusCode::NOT_FOUND),
            "iter {i}: unexpected seal status {}",
            seal_res.status()
        );

        let health = client
            .get(format!("{base}/api/v1/dicom/retrievals/{rid}"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap();
        assert_eq!(
            health.status(),
            StatusCode::OK,
            "iter {i}: gateway must remain healthy after concurrent export delete during seal"
        );
    }

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_cancel_paused_delivery_then_authorize_settles_partial() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 64 * 1024 * 1024, 512),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _, sops) = seed_study(&mem, 2);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-paused")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-p-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-p-r")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rid = ret["retrievalId"].as_str().unwrap().to_string();
    assert_eq!(
        wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await["state"],
        "ready"
    );

    let exp: Value = client
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-p-e")
        .json(&json!({
            "retrievalId": rid,
            "nodeId": "lab",
            "profileRevision": "r1",
            "family": "derivedMR",
            "method": { "app": "r3" },
            "resultDigest": "paused-cancel",
            "mapping": { "spatialReferenceRole": "uni" },
            "objectCount": 2
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let eid = exp["exportId"].as_str().unwrap().to_string();
    let ser = exp["seriesInstanceUid"].as_str().unwrap();
    for idx in 0..2 {
        let b = make_mr(
            "PAT001",
            &study_uid,
            ser,
            exp["slots"][idx]["sopInstanceUid"].as_str().unwrap(),
            (idx + 1) as u32,
            (idx + 1) as f64,
            Some(&sops[idx]),
            false,
        );
        assert_eq!(
            client
                .post(format!("{base}/api/v1/dicom/exports/{eid}/objects/{idx}"))
                .bearer_auth(&tok)
                .header("Content-Type", "application/dicom")
                .body(b)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    let sealed: Value = client
        .post(format!("{base}/api/v1/dicom/exports/{eid}/seal"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Reject slot 1 -> transfer becomes partial.
    mem.set_store_behavior(MemoryStoreBehavior::RejectSlot(1));
    let created: Value = client
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-p-t")
        .json(&json!({
            "exportId": eid,
            "manifestDigest": sealed["manifestDigest"],
            "profileRevision": "r1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tid = created["transferId"].as_str().unwrap().to_string();
    assert_eq!(
        wait_transfer(&client, &base, &tok, &tid).await["state"],
        "partial"
    );

    // Bump profile revision -> retry pauses transfer immediately once settled.
    pacs.update_node_profile_revision("lab", "r2").unwrap();
    let retry_paused = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/retry"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-p-retry")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_paused.status(), StatusCode::CONFLICT);
    let retry_paused_body: Value = retry_paused.json().await.unwrap();
    assert_eq!(retry_paused_body["error"]["code"], "transfer-paused");

    // Cancel while paused, then authorize revision -> must settle to `partial`, NOT hang in `reconciling`!
    mem.set_store_behavior(MemoryStoreBehavior::AcceptAll);
    let cancel_v: Value = client
        .post(format!("{base}/api/v1/dicom/transfers/{tid}/cancel"))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cancel_v["state"], "paused");
    assert_eq!(cancel_v["cancellationRequested"], true);

    pacs.authorize_revision(&tid, "op", "reviewed").unwrap();
    let settled = wait_transfer(&client, &base, &tok, &tid).await;
    assert_eq!(
        settled["state"], "partial",
        "cancelled-while-paused delivery must settle to partial after authorize_revision, got {settled}"
    );
    assert_eq!(settled["counts"]["accepted"], 1);
    assert_eq!(settled["counts"]["unsent"], 1);

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_immediate_retry_and_sse_subscribe_after_partial_never_gets_stale_done() {
    let dir = tempfile::tempdir().unwrap();
    let running = server::start(serve_config(
        dir.path().to_path_buf(),
        false,
        pacs_config("r1", 64 * 1024 * 1024, 512),
    ))
    .await
    .unwrap();
    let base = running.base_url("http");
    let pacs = running.pacs.clone().unwrap();
    let mem = pacs.memory_backend("lab").unwrap();
    let (study_uid, _, sops) = seed_study(&mem, 2);

    let client = reqwest::Client::new();
    let (tok, owner) = pair(&client, &base).await;
    pacs.grant_owner(grant_all(&owner, "dr-r3-sse")).unwrap();

    let search: Value = client
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-sse-s")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let series_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = client
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&tok)
        .header("Idempotency-Key", "r3-sse-r")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rid = ret["retrievalId"].as_str().unwrap().to_string();
    assert_eq!(
        wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await["state"],
        "ready"
    );

    // Repeat with a fresh export per round to catch any race between state
    // persistence, `done` emission, and guard release.
    for round in 0..7 {
        let exp: Value = client
            .post(format!("{base}/api/v1/dicom/exports"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-sse-e-{round}"))
            .json(&json!({
                "retrievalId": rid,
                "nodeId": "lab",
                "profileRevision": "r1",
                "family": "derivedMR",
                "method": { "app": "r3" },
                "resultDigest": format!("sse-retry-order-{round}"),
                "mapping": { "spatialReferenceRole": "uni" },
                "objectCount": 2
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let eid = exp["exportId"].as_str().unwrap().to_string();
        let ser = exp["seriesInstanceUid"].as_str().unwrap();
        for idx in 0..2 {
            let b = make_mr(
                "PAT001",
                &study_uid,
                ser,
                exp["slots"][idx]["sopInstanceUid"].as_str().unwrap(),
                (idx + 1) as u32,
                (idx + 1) as f64,
                Some(&sops[idx]),
                false,
            );
            assert_eq!(
                client
                    .post(format!("{base}/api/v1/dicom/exports/{eid}/objects/{idx}"))
                    .bearer_auth(&tok)
                    .header("Content-Type", "application/dicom")
                    .body(b)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
        let sealed: Value = client
            .post(format!("{base}/api/v1/dicom/exports/{eid}/seal"))
            .bearer_auth(&tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let gate = std::sync::Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let gate_worker = gate.clone();
        let (entered, mut waiting) = tokio::sync::mpsc::channel(1);
        mem.set_store_transform(Some(move |slot: usize, bytes: &[u8]| {
            if slot == 1 {
                entered.try_send(()).unwrap();
                let (lock, cvar) = &*gate_worker;
                let released = lock.lock().unwrap();
                let (_guard, wait) = cvar
                    .wait_timeout_while(released, Duration::from_secs(10), |r| !*r)
                    .unwrap();
                assert!(!wait.timed_out(), "worker barrier timed out");
            }
            bytes.to_vec()
        }));
        mem.set_store_behavior(if round < 5 {
            MemoryStoreBehavior::RejectSlot(1)
        } else {
            MemoryStoreBehavior::AcceptAll
        });
        mem.set_delay_ms(0);
        let created: Value = client
            .post(format!("{base}/api/v1/dicom/transfers"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-sse-t-{round}"))
            .json(&json!({
                "exportId": eid,
                "manifestDigest": sealed["manifestDigest"],
                "profileRevision": "r1"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tid = created["transferId"].as_str().unwrap().to_string();
        tokio::time::timeout(Duration::from_secs(8), waiting.recv())
            .await
            .unwrap()
            .unwrap();
        // Subscribe BEFORE releasing the worker on slot 1 so `done` cannot already
        // be in the replay, then poll tightly to catch the instant `partial` becomes visible.
        let (replay, mut pre_rx) = pacs.subscribe_transfer(&owner, &tok, &tid).unwrap();
        assert!(
            !replay.iter().any(|ev| ev.name == "done"),
            "round {round}: worker settled before barrier was released"
        );
        let pending = dir.path().join("pacs/state.pending");
        if round == 5 {
            std::fs::create_dir(&pending).unwrap();
        } else if round == 6 {
            pacs.update_node_profile_revision("lab", "r2").unwrap();
            let (replay, _) = pacs.subscribe_transfer(&owner, &tok, &tid).unwrap();
            assert!(replay.iter().all(|ev| ev.name != "done"));
            assert!(pre_rx.try_recv().is_err());
        }
        {
            let (lock, cvar) = &*gate;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        if round >= 5 {
            let done = tokio::time::timeout(Duration::from_secs(8), async {
                loop {
                    let ev = pre_rx.recv().await.unwrap();
                    assert!(ev.data.get("objects").is_none());
                    if ev.name == "done" {
                        break ev.data;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(done["state"], "paused");
            assert_eq!(done["counts"]["accepted"], 2);
            let snapshot = pacs.get_transfer(&owner, &tok, &tid).unwrap();
            if round == 5 {
                assert_eq!(snapshot["error"]["code"], "storage-error");
                std::fs::remove_dir(&pending).unwrap();
            }
            mem.set_store_transform(None::<fn(usize, &[u8]) -> Vec<u8>>);
            pacs.authorize_revision(&tid, "op", "lab").unwrap();
            let final_state = wait_transfer(&client, &base, &tok, &tid).await;
            assert_eq!(final_state["state"], "accepted");
            assert!(final_state["error"].is_null());
            continue;
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let snap = pacs.get_transfer(&owner, &tok, &tid).unwrap();
            if snap["state"] == "partial" {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "round {round}: transfer did not settle to partial: {snap}"
            );
            tokio::task::yield_now().await;
        }
        mem.set_store_transform(None::<fn(usize, &[u8]) -> Vec<u8>>);
        let mut saw_done = false;
        while let Ok(ev) = pre_rx.try_recv() {
            if ev.name == "done" {
                saw_done = true;
            }
        }
        assert!(
            saw_done,
            "round {round}: terminal done event was not emitted before settled state became visible"
        );

        // Immediately retry with a delay and subscribe to SSE: retry must not conflict and the
        // new SSE stream must finish with `succeeded`, never a stale `partial` done event.
        mem.set_store_behavior(MemoryStoreBehavior::AcceptAll);
        mem.set_delay_ms(25);
        let retry = client
            .post(format!("{base}/api/v1/dicom/transfers/{tid}/retry"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", format!("r3-sse-retry-{round}"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            retry.status(),
            StatusCode::ACCEPTED,
            "round {round}: immediate retry after partial conflicted"
        );
        let sse_body = tokio::time::timeout(Duration::from_secs(15), async {
            client
                .get(format!("{base}/api/v1/dicom/transfers/{tid}/events"))
                .bearer_auth(&tok)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap()
        })
        .await
        .expect("SSE stream timed out waiting for retry completion");
        let done_line = sse_body
            .split("\n\n")
            .find(|block| block.contains("event: done"))
            .and_then(|block| block.lines().find_map(|l| l.strip_prefix("data: ")))
            .expect("SSE stream ended without a done event");
        let done_json: Value = serde_json::from_str(done_line).unwrap();
        assert_eq!(
            done_json["state"], "accepted",
            "round {round}: retry SSE stream closed prematurely with stale event: {done_json}"
        );
        assert_eq!(done_json["counts"]["accepted"], 2);

        // Both delivery-complete audit entries must carry their settled snapshot's
        // sequence, with the retry's accepted entry strictly larger than partial.
        let audit_path = dir.path().join("pacs/audit.jsonl");
        let audit_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let (partial_seq, accepted_seq) = loop {
            let text = std::fs::read_to_string(&audit_path).unwrap_or_default();
            let mut partial = None;
            let mut accepted = None;
            for line in text.lines() {
                if let Ok(entry) = serde_json::from_str::<Value>(line) {
                    if entry["action"] == "delivery-complete"
                        && entry["resourceId"].as_str() == Some(tid.as_str())
                    {
                        let seq = entry["details"]["sequence"].as_u64();
                        match entry["outcome"].as_str() {
                            Some("partial") => partial = seq,
                            Some("accepted") => accepted = seq,
                            _ => {}
                        }
                    }
                }
            }
            if let (Some(p), Some(a)) = (partial, accepted) {
                break (p, a);
            }
            assert!(
                tokio::time::Instant::now() < audit_deadline,
                "round {round}: missing delivery-complete audit sequences (partial={partial:?}, accepted={accepted:?})"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert!(
            accepted_seq > partial_seq,
            "round {round}: retry audit sequence ({accepted_seq}) must exceed partial ({partial_seq})"
        );
    }

    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_quota_exceeded_and_mixed_identity_leave_zero_orphan_blobs() {
    // Part A: Tiny 1-byte owner quota (with generous spool limit so store_blob itself rejects)
    // must fail with `quota-exceeded` and write ZERO blob files to disk!
    {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = pacs_config("r1", 1, 64);
        cfg.limits.receiver_spool_bytes = 64 * 1024 * 1024;
        let running = server::start(serve_config(dir.path().to_path_buf(), false, cfg))
            .await
            .unwrap();
        let base = running.base_url("http");
        let pacs = running.pacs.clone().unwrap();
        let mem = pacs.memory_backend("lab").unwrap();
        seed_study(&mem, 3);

        let client = reqwest::Client::new();
        let (tok, owner) = pair(&client, &base).await;
        pacs.grant_owner(grant_all(&owner, "dr-r3-quota")).unwrap();

        let search: Value = client
            .post(format!("{base}/api/v1/dicom/searches"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", "r3-q-s")
            .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let series_id = search["studies"][0]["series"][0]["seriesId"]
            .as_str()
            .unwrap();
        let ret: Value = client
            .post(format!("{base}/api/v1/dicom/retrievals"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", "r3-q-r")
            .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let settled =
            wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await;
        assert_eq!(settled["state"], "failed");
        assert_eq!(settled["error"]["code"], "quota-exceeded");
        pacs.run_cleanups().await;

        let st: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("pacs/state.json")).unwrap())
                .unwrap();
        assert_eq!(
            std::fs::read_dir(dir.path().join("pacs/blobs"))
                .unwrap()
                .count(),
            0,
            "quota-exceeded retrieval must leave zero orphan blob files"
        );
        assert_eq!(st["blobRefs"].as_object().unwrap().len(), 0);
        assert_eq!(st["pendingCleanups"].as_array().unwrap().len(), 0);
        assert_eq!(st["pendingUnlinks"].as_array().unwrap().len(), 0);
        assert_eq!(mem.local_copy_count(), 0);
        running.shutdown().await;
    }

    // Part B: Mixed-patient series batch error must leave ZERO orphan blobs and ZERO local copies!
    {
        let dir = tempfile::tempdir().unwrap();
        let running = server::start(serve_config(
            dir.path().to_path_buf(),
            false,
            pacs_config("r1", 64 * 1024 * 1024, 512),
        ))
        .await
        .unwrap();
        let base = running.base_url("http");
        let pacs = running.pacs.clone().unwrap();
        let mem = pacs.memory_backend("lab").unwrap();
        let (study_uid, series_uid, sops) = seed_study(&mem, 20);
        mem.insert_remote(make_mr(
            "PAT999",
            &study_uid,
            &series_uid,
            &sops[8],
            9,
            9.0,
            None,
            false,
        ))
        .unwrap();

        let client = reqwest::Client::new();
        let (tok, owner) = pair(&client, &base).await;
        pacs.grant_owner(grant_all(&owner, "dr-r3-mixed")).unwrap();

        let search: Value = client
            .post(format!("{base}/api/v1/dicom/searches"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", "r3-m-s")
            .json(&json!({ "nodeId": "lab", "profileRevision": "r1", "filters": { "patientId": "PAT001" } }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let series_id = search["studies"][0]["series"][0]["seriesId"]
            .as_str()
            .unwrap();
        let ret: Value = client
            .post(format!("{base}/api/v1/dicom/retrievals"))
            .bearer_auth(&tok)
            .header("Idempotency-Key", "r3-m-r")
            .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": series_id }] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let settled =
            wait_transfer(&client, &base, &tok, ret["transferId"].as_str().unwrap()).await;
        assert_eq!(settled["state"], "failed");
        assert_eq!(settled["error"]["code"], "mixed-identity");
        pacs.run_cleanups().await;

        let st: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("pacs/state.json")).unwrap())
                .unwrap();
        assert_eq!(
            std::fs::read_dir(dir.path().join("pacs/blobs"))
                .unwrap()
                .count(),
            0,
            "mixed-identity failed batch must leave zero orphan blob files"
        );
        assert_eq!(st["blobRefs"].as_object().unwrap().len(), 0);
        assert_eq!(st["pendingCleanups"].as_array().unwrap().len(), 0);
        assert_eq!(st["pendingUnlinks"].as_array().unwrap().len(), 0);
        assert_eq!(mem.local_copy_count(), 0);
        running.shutdown().await;
    }
}

#[test]
fn r3_utf8_and_latin1_patient_names_preserved() {
    let build_with_cs = |cs: Option<&[u8]>, name: &[u8]| -> Vec<u8> {
        let mut out = vec![0u8; 128];
        out.extend_from_slice(b"DICM");
        let push = |buf: &mut Vec<u8>, g: u16, e: u16, vr: &[u8; 2], data: &[u8]| {
            buf.extend_from_slice(&g.to_le_bytes());
            buf.extend_from_slice(&e.to_le_bytes());
            buf.extend_from_slice(vr);
            let pad = usize::from(data.len() % 2 == 1);
            let pad_byte = if vr == b"UI" || vr == b"OB" || vr == b"OW" {
                0
            } else {
                b' '
            };
            let total = data.len() + pad;
            if matches!(vr, b"OB" | b"OW" | b"SQ" | b"UN" | b"UT") {
                buf.extend_from_slice(&0u16.to_le_bytes());
                buf.extend_from_slice(&(total as u32).to_le_bytes());
            } else {
                buf.extend_from_slice(&(total as u16).to_le_bytes());
            }
            buf.extend_from_slice(data);
            if pad == 1 {
                buf.push(pad_byte);
            }
        };
        let mut meta = Vec::new();
        push(&mut meta, 0x0002, 0x0001, b"OB", &[0x00, 0x01]);
        push(
            &mut meta,
            0x0002,
            0x0002,
            b"UI",
            b"1.2.840.10008.5.1.4.1.1.4",
        );
        push(&mut meta, 0x0002, 0x0003, b"UI", b"1.4");
        push(&mut meta, 0x0002, 0x0010, b"UI", b"1.2.840.10008.1.2.1");
        push(
            &mut out,
            0x0002,
            0x0000,
            b"UL",
            &(meta.len() as u32).to_le_bytes(),
        );
        out.extend_from_slice(&meta);
        if let Some(c) = cs {
            push(&mut out, 0x0008, 0x0005, b"CS", c);
        }
        push(
            &mut out,
            0x0008,
            0x0016,
            b"UI",
            b"1.2.840.10008.5.1.4.1.1.4",
        );
        push(&mut out, 0x0008, 0x0018, b"UI", b"1.4");
        push(&mut out, 0x0010, 0x0010, b"PN", name);
        push(&mut out, 0x0010, 0x0020, b"LO", b"PAT001");
        push(&mut out, 0x0020, 0x000D, b"UI", b"1.2");
        push(&mut out, 0x0020, 0x000E, b"UI", b"1.3");
        out
    };

    // Declared ISO_IR 192 UTF-8 patient name preserved.
    let utf8_bytes = build_with_cs(Some(b"ISO_IR 192"), "MÜL^JAN".as_bytes());
    let parsed_utf8 = compute_server::pacs::dicom::parse_dicom(&utf8_bytes).unwrap();
    assert_eq!(parsed_utf8.original_attributes.patient_name, "MÜL^JAN");

    // Declared ISO_IR 100 Latin-1 patient names preserved distinctly without UTF-8 guessing.
    let latin1_a = build_with_cs(Some(b"ISO_IR 100"), b"M\xFCLLER^A");
    let latin1_b = build_with_cs(Some(b"ISO_IR 100"), b"M\xF6LLER^A");
    let name_a = compute_server::pacs::dicom::parse_dicom(&latin1_a)
        .unwrap()
        .original_attributes
        .patient_name;
    let name_b = compute_server::pacs::dicom::parse_dicom(&latin1_b)
        .unwrap()
        .original_attributes
        .patient_name;
    assert_eq!(name_a, "M\u{00fc}LLER^A");
    assert_eq!(name_b, "M\u{00f6}LLER^A");
    assert_ne!(name_a, name_b);

    // Charsetless non-ASCII bytes are rejected under strict ASCII default.
    let no_cs_non_ascii = build_with_cs(None, b"M\xE9LLER^A");
    assert!(compute_server::pacs::dicom::parse_dicom(&no_cs_non_ascii).is_err());
}

#[tokio::test]
async fn stage3_readback_coercion_duplicate_viewer_and_strict_origins() {
    // 1. Config validation rejects immutable attributes, unknown coercion names,
    //    coercionPolicy="none" with non-empty allowedCoercions, readBack without retrieve,
    //    and empty product metadata.
    for bad_attr in [
        "PatientID",
        "IssuerOfPatientID",
        "Modality",
        "SOPInstanceUID",
        "ImagePositionPatient",
        "SpacingBetweenSlices",
        "PixelData",
        "RescaleSlope",
        "MisspelledTag",
    ] {
        let mut cfg = pacs_config("r1", 10_000_000, 32);
        cfg.nodes[0].coercion_policy = "allowlist".into();
        cfg.nodes[0].allowed_coercions = vec![bad_attr.to_string()];
        assert!(
            cfg.validate().is_err(),
            "allowedCoercions must reject invalid/immutable attribute {bad_attr}"
        );
    }
    {
        let mut cfg = pacs_config("r1", 10_000_000, 32);
        cfg.nodes[0].coercion_policy = "none".into();
        cfg.nodes[0].allowed_coercions = vec!["PatientName".into()];
        assert!(
            cfg.validate().is_err(),
            "coercionPolicy='none' must reject non-empty allowedCoercions"
        );
    }
    {
        let mut cfg = pacs_config("r1", 10_000_000, 32);
        cfg.nodes[0].operations = vec![PacsOperation::Store];
        cfg.nodes[0].verification = vec![VerificationMethod::ReadBack];
        assert!(
            cfg.validate().is_err(),
            "readBack verification must require retrieve operation"
        );
    }
    {
        let mut cfg = pacs_config("r1", 10_000_000, 32);
        cfg.nodes[0].viewer_product = Some(compute_server::pacs::config::ProductRecord {
            name: "".into(),
            version: "1.0".into(),
        });
        assert!(
            cfg.validate().is_err(),
            "empty viewerProduct.name must fail validation"
        );
    }

    // 2. Start server with ReadBack verification, allowedCoercions=["PatientName"], and strict_origins=true.
    let dir = tempfile::tempdir().unwrap();
    let mut pcfg = pacs_config("r3", 20_000_000, 64);
    pcfg.nodes[0].verification = vec![VerificationMethod::Query, VerificationMethod::ReadBack];
    pcfg.nodes[0].coercion_policy = "allowlist".into();
    pcfg.nodes[0].allowed_coercions = vec!["PatientName".to_string()];
    pcfg.nodes[0].duplicate_policy = "reject-duplicate".to_string();
    pcfg.nodes[0].viewer_product = Some(compute_server::pacs::config::ProductRecord {
        name: "Orthanc Stone Web Viewer".into(),
        version: "25.6.3".into(),
    });
    let mut scfg = serve_config(dir.path().to_path_buf(), false, pcfg);
    scfg.strict_origins = true;
    scfg.allow_origins = vec!["https://pacs.hospital.example".to_string()];

    let running = server::start(scfg).await.unwrap();
    let base = running.base_url("http");
    let http = reqwest::Client::new();

    // 3. Strict-origin CORS isolation: built-in Neurodesk and loopback origins are denied;
    //    only explicit --allow-origin receives CORS + Access-Control-Allow-Private-Network.
    for denied in [
        "https://webapps.neurodesk.org",
        "http://localhost:5173",
        "https://evil.example",
    ] {
        let pre = http
            .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/info"))
            .header("Origin", denied)
            .header("Access-Control-Request-Method", "GET")
            .header("Access-Control-Request-Private-Network", "true")
            .send()
            .await
            .unwrap();
        assert_eq!(pre.status(), StatusCode::NO_CONTENT);
        assert!(pre.headers().get("access-control-allow-origin").is_none());
        assert!(pre
            .headers()
            .get("access-control-allow-private-network")
            .is_none());
        let get = http
            .get(format!("{base}/api/v1/info"))
            .header("Origin", denied)
            .send()
            .await
            .unwrap();
        assert_eq!(get.status(), StatusCode::FORBIDDEN);
    }
    let allowed_pre = http
        .request(reqwest::Method::OPTIONS, format!("{base}/api/v1/info"))
        .header("Origin", "https://pacs.hospital.example")
        .header("Access-Control-Request-Method", "POST")
        .header("Access-Control-Request-Private-Network", "true")
        .send()
        .await
        .unwrap();
    assert_eq!(allowed_pre.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        allowed_pre
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("https://pacs.hospital.example")
    );
    assert_eq!(
        allowed_pre
            .headers()
            .get("access-control-allow-private-network")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );

    // Pair + grant + insert source instance.
    let (token, owner) = pair(&http, &base).await;
    let pacs = running.pacs.as_ref().unwrap().clone();
    pacs.grant_owner(OwnerGrant {
        owner: owner.clone(),
        principal: "clinic-principal".into(),
        node_id: "lab".into(),
        operations: vec![
            PacsOperation::Search,
            PacsOperation::Retrieve,
            PacsOperation::Store,
        ],
        output_families: vec!["derivedMR".into()],
        study_scope: StudyScope {
            allow_all_studies: true,
            ..Default::default()
        },
        granted_by: "ops".into(),
        granted_at: "2026-01-01T00:00:00Z".into(),
    })
    .unwrap();
    let mem: std::sync::Arc<MemoryPacs> = pacs.memory_backend("lab").unwrap();
    let study_uid = "1.2.826.0.1.3680043.10.300.1";
    let series_uid = "1.2.826.0.1.3680043.10.300.2";
    let src_sop = "1.2.826.0.1.3680043.10.300.3.1";
    mem.insert_remote(make_mr(
        "PAT001", study_uid, series_uid, src_sop, 1, 0.0, None, false,
    ))
    .unwrap();

    // Retrieve source once.
    let search: Value = http
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "s3-search")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r3", "filters": { "patientId": "PAT001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let search_id = search["searchId"].as_str().unwrap();
    let ser_id = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret: Value = http
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "s3-ret")
        .json(&json!({ "searchId": search_id, "inputs": [{ "role": "uni", "seriesId": ser_id }] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ret_id = ret["retrievalId"].as_str().unwrap();
    for _ in 0..40 {
        let r: Value = http
            .get(format!("{base}/api/v1/dicom/retrievals/{ret_id}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if r["status"] == "ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let run_export_and_deliver = |key_prefix: &'static str, digest: &'static str| {
        let http = http.clone();
        let base = base.clone();
        let token = token.clone();
        let ret_id = ret_id.to_string();
        async move {
            let exp: Value = http
                .post(format!("{base}/api/v1/dicom/exports"))
                .bearer_auth(&token)
                .header("Idempotency-Key", format!("{key_prefix}-exp"))
                .json(&json!({
                    "retrievalId": ret_id,
                    "nodeId": "lab",
                    "profileRevision": "r3",
                    "family": "derivedMR",
                    "method": { "name": "easy-mp2rage", "version": "0.8.20261124" },
                    "resultDigest": digest,
                    "mapping": { "spatialReferenceRole": "uni" },
                    "objectCount": 1
                }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let exp_id = exp["exportId"].as_str().unwrap().to_string();
            let out_series = exp["seriesInstanceUid"].as_str().unwrap().to_string();
            let out_sop = exp["slots"][0]["sopInstanceUid"]
                .as_str()
                .unwrap()
                .to_string();
            let dcm = make_mr(
                "PAT001",
                study_uid,
                &out_series,
                &out_sop,
                1,
                0.0,
                Some(src_sop),
                false,
            );
            let up = http
                .post(format!("{base}/api/v1/dicom/exports/{exp_id}/objects/0"))
                .bearer_auth(&token)
                .header("Content-Type", "application/dicom")
                .body(dcm)
                .send()
                .await
                .unwrap();
            assert_eq!(up.status(), StatusCode::OK);
            let seal: Value = http
                .post(format!("{base}/api/v1/dicom/exports/{exp_id}/seal"))
                .bearer_auth(&token)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let tx: Value = http
                .post(format!("{base}/api/v1/dicom/transfers"))
                .bearer_auth(&token)
                .header("Idempotency-Key", format!("{key_prefix}-tx"))
                .json(&json!({
                    "exportId": exp_id,
                    "manifestDigest": seal["manifestDigest"],
                    "profileRevision": "r3"
                }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let tid = tx["transferId"].as_str().unwrap().to_string();
            for _ in 0..80 {
                let snap: Value = http
                    .get(format!("{base}/api/v1/dicom/transfers/{tid}"))
                    .bearer_auth(&token)
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if matches!(
                    snap["state"].as_str(),
                    Some("accepted" | "partial" | "failed" | "cancelled" | "unknown")
                ) {
                    return snap;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("transfer {tid} did not settle");
        }
    };

    // 4a. Clean read-back verification.
    let clean_snap = run_export_and_deliver("s3-clean", "sha256:clean-1").await;
    assert_eq!(clean_snap["state"], "accepted");
    assert_eq!(clean_snap["verification"]["query"]["complete"], true);
    assert_eq!(clean_snap["verification"]["readBack"]["complete"], true);
    assert_eq!(clean_snap["verification"]["readBack"]["verified"], 1);
    assert_eq!(
        clean_snap["verification"]["readBack"]["coercions"],
        json!([])
    );
    assert_eq!(
        clean_snap["verification"]["readBack"]["escalations"],
        json!([])
    );
    assert_eq!(clean_snap["verification"]["readBack"]["maxPixelDelta"], 0.0);

    // 4b. Operator viewer confirmation via live operator.sock!
    let tid_clean = clean_snap["transferId"].as_str().unwrap().to_string();
    let op_resp = compute_server::pacs::operator::try_send(
        dir.path(),
        &compute_server::pacs::operator::OperatorRequest::RecordViewerConfirmation {
            transfer_id: tid_clean.clone(),
            operator: "physicist-1".into(),
            viewer_product: "Orthanc Stone Web Viewer".into(),
            viewer_version: "25.6.3".into(),
            patient_verified: true,
            study_verified: true,
            geometry_verified: true,
            units_verified: true,
            notes: "Rendered T1 map under PAT001 with ms windowing".into(),
        },
    )
    .await
    .unwrap()
    .expect("live operator.sock should answer");
    assert!(op_resp.ok);
    let after_viewer: Value = http
        .get(format!("{base}/api/v1/dicom/transfers/{tid_clean}"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_viewer["verification"]["viewer"]["complete"], true);
    assert_eq!(
        after_viewer["verification"]["viewer"]["viewerProduct"],
        "Orthanc Stone Web Viewer"
    );

    // 4c. Permitted coercion (PatientName in allowedCoercions): complete=true, recorded WITHOUT leaking raw PHI!
    mem.set_store_transform(Some(|_slot: usize, raw: &[u8]| {
        let mut out = raw.to_vec();
        let needle = b"DOE^JANE";
        let repl = b"DOE^MOD1";
        if let Some(idx) = out.windows(needle.len()).position(|w| w == needle) {
            out[idx..idx + repl.len()].copy_from_slice(repl);
        }
        out
    }));
    let coerced_snap = run_export_and_deliver("s3-coerced", "sha256:coerced-1").await;
    assert_eq!(coerced_snap["state"], "accepted");
    assert_eq!(coerced_snap["verification"]["readBack"]["complete"], true);
    assert_eq!(
        coerced_snap["verification"]["readBack"]["coercions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        coerced_snap["verification"]["readBack"]["coercions"][0]["attribute"],
        "PatientName"
    );
    assert_eq!(
        coerced_snap["verification"]["readBack"]["escalations"],
        json!([])
    );
    let serialized_coerced = serde_json::to_string(&coerced_snap).unwrap();
    assert!(
        !serialized_coerced.contains("DOE^MOD1") && !serialized_coerced.contains("DOE^JANE"),
        "read-back coercion records must never echo raw PatientName PHI"
    );

    // 4d. Unexpected pixel corruption + disallowed attribute coercion -> escalated!
    mem.set_store_transform(Some(|_slot: usize, raw: &[u8]| {
        let mut out = raw.to_vec();
        // Tamper SeriesDescription (NOT in allowedCoercions) AND last pixel word.
        let needle = b"UNI_Images";
        let repl = b"BAD_Series";
        if let Some(idx) = out.windows(needle.len()).position(|w| w == needle) {
            out[idx..idx + repl.len()].copy_from_slice(repl);
        }
        let n = out.len();
        out[n - 2] ^= 0xFF;
        out
    }));
    let escalated_snap = run_export_and_deliver("s3-escalated", "sha256:escalated-1").await;
    assert_eq!(
        escalated_snap["verification"]["readBack"]["complete"],
        false
    );
    assert_eq!(escalated_snap["verification"]["readBack"]["verified"], 0);
    let esc_attrs: Vec<&str> = escalated_snap["verification"]["readBack"]["escalations"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["attribute"].as_str())
        .collect();
    assert!(
        esc_attrs.contains(&"PixelData"),
        "pixel tamper must escalate: {esc_attrs:?}"
    );
    assert!(
        esc_attrs.contains(&"SeriesDescription"),
        "disallowed coercion must escalate: {esc_attrs:?}"
    );
    assert!(
        escalated_snap["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("read-back")),
        "read-back escalation must surface a transfer warning"
    );

    // 4e. Duplicate-UID behavior: RejectDuplicate rejects storing an already-existing SOP UID.
    mem.set_store_transform(None::<fn(usize, &[u8]) -> Vec<u8>>);
    mem.set_store_behavior(MemoryStoreBehavior::RejectDuplicate);
    let dup_bytes = make_mr(
        "PAT001", study_uid, series_uid, src_sop, 1, 0.0, None, false,
    );
    let dup_receipt = compute_server::pacs::adapter::NodeAdapter::Memory(mem.clone())
        .store_object(0, src_sop, &dup_bytes)
        .await
        .unwrap();
    assert_eq!(
        dup_receipt.outcome,
        compute_server::pacs::adapter::StoreSlotOutcome::Rejected
    );

    running.shutdown().await;
}

#[tokio::test]
async fn stage3_readback_edge_cases_auth_recheck_and_viewer_gating() {
    use compute_server::pacs::dicom::compare_read_back;

    fn elem(g: u16, e: u16, vr: &[u8; 2], data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&g.to_le_bytes());
        out.extend_from_slice(&e.to_le_bytes());
        out.extend_from_slice(vr);
        let pad = usize::from(data.len() % 2 == 1);
        let pad_byte = if vr == b"UI" || vr == b"OB" || vr == b"OW" {
            0u8
        } else {
            b' '
        };
        let total = data.len() + pad;
        if matches!(vr, b"OB" | b"OW" | b"SQ" | b"UN" | b"UT" | b"OF" | b"OD") {
            out.extend_from_slice(&[0, 0]);
            out.extend_from_slice(&(total as u32).to_le_bytes());
        } else {
            out.extend_from_slice(&(total as u16).to_le_bytes());
        }
        out.extend_from_slice(data);
        if pad == 1 {
            out.push(pad_byte);
        }
        out
    }

    #[allow(clippy::too_many_arguments)]
    fn build_vec_dcm(
        modality: &str,
        issuer: &str,
        slice_thickness: Option<&str>,
        spacing_between: Option<&str>,
        orientation: &str,
        bits_stored: u16,
        high_bit: u16,
        slope: Option<&str>,
        rescale_type: &str,
        zero_pixels: bool,
        extra: &[u8],
    ) -> Vec<u8> {
        let sop_class = "1.2.840.10008.5.1.4.1.1.4";
        let sop_uid = "1.2.826.0.1.3680043.10.900.3.1";
        let mut meta = Vec::new();
        meta.extend(elem(0x0002, 0x0001, b"OB", &[0x00, 0x01]));
        meta.extend(elem(0x0002, 0x0002, b"UI", sop_class.as_bytes()));
        meta.extend(elem(0x0002, 0x0003, b"UI", sop_uid.as_bytes()));
        meta.extend(elem(0x0002, 0x0010, b"UI", b"1.2.840.10008.1.2.1"));
        let mut out = vec![0u8; 128];
        out.extend_from_slice(b"DICM");
        out.extend(elem(
            0x0002,
            0x0000,
            b"UL",
            &(meta.len() as u32).to_le_bytes(),
        ));
        out.extend(meta);
        out.extend(elem(0x0008, 0x0008, b"CS", b"DERIVED\\SECONDARY"));
        out.extend(elem(0x0008, 0x0016, b"UI", sop_class.as_bytes()));
        out.extend(elem(0x0008, 0x0018, b"UI", sop_uid.as_bytes()));
        out.extend(elem(0x0008, 0x0020, b"DA", b"20260101"));
        out.extend(elem(0x0008, 0x0060, b"CS", modality.as_bytes()));
        out.extend(elem(0x0010, 0x0010, b"PN", b"DOE^JANE"));
        out.extend(elem(0x0010, 0x0020, b"LO", b"PAT001"));
        out.extend(elem(0x0010, 0x0021, b"LO", issuer.as_bytes()));
        if let Some(st) = slice_thickness {
            out.extend(elem(0x0018, 0x0050, b"DS", st.as_bytes()));
        }
        if let Some(sb) = spacing_between {
            out.extend(elem(0x0018, 0x0088, b"DS", sb.as_bytes()));
        }
        out.extend(elem(0x0020, 0x000D, b"UI", b"1.2.826.0.1.3680043.10.900.1"));
        out.extend(elem(0x0020, 0x000E, b"UI", b"1.2.826.0.1.3680043.10.900.2"));
        out.extend(elem(0x0020, 0x0032, b"DS", b"0\\0\\0"));
        out.extend(elem(0x0020, 0x0037, b"DS", orientation.as_bytes()));
        out.extend(elem(
            0x0020,
            0x0052,
            b"UI",
            b"1.2.826.0.1.3680043.10.900.99",
        ));
        out.extend(elem(0x0028, 0x0002, b"US", &1u16.to_le_bytes()));
        out.extend(elem(0x0028, 0x0004, b"CS", b"MONOCHROME2"));
        out.extend(elem(0x0028, 0x0010, b"US", &4u16.to_le_bytes()));
        out.extend(elem(0x0028, 0x0011, b"US", &4u16.to_le_bytes()));
        out.extend(elem(0x0028, 0x0030, b"DS", b"1\\1"));
        out.extend(elem(0x0028, 0x0100, b"US", &16u16.to_le_bytes()));
        out.extend(elem(0x0028, 0x0101, b"US", &bits_stored.to_le_bytes()));
        out.extend(elem(0x0028, 0x0102, b"US", &high_bit.to_le_bytes()));
        out.extend(elem(0x0028, 0x0103, b"US", &0u16.to_le_bytes()));
        out.extend(elem(0x0028, 0x1052, b"DS", b"0"));
        if let Some(sl) = slope {
            out.extend(elem(0x0028, 0x1053, b"DS", sl.as_bytes()));
        }
        out.extend(elem(0x0028, 0x1054, b"LO", rescale_type.as_bytes()));
        out.extend_from_slice(extra);
        let mut px = Vec::with_capacity(32);
        for i in 0..16u16 {
            px.extend_from_slice(&(if zero_pixels { 0 } else { 100 + i }).to_le_bytes());
        }
        out.extend(elem(0x7FE0, 0x0010, b"OW", &px));
        out
    }

    let base_dcm = build_vec_dcm(
        "MR",
        "HOSP",
        Some("1"),
        Some("1"),
        "1\\0\\0\\0\\1\\0",
        16,
        15,
        Some("1"),
        "ms",
        false,
        &[],
    );
    let zero_dcm = build_vec_dcm(
        "MR",
        "HOSP",
        Some("1"),
        Some("1"),
        "1\\0\\0\\0\\1\\0",
        16,
        15,
        Some("1"),
        "ms",
        true,
        &[],
    );

    let cases: Vec<(&str, &Vec<u8>, Vec<u8>, f64)> = vec![
        (
            "NaN RescaleSlope",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("NaN"),
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "NaN SliceThickness",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("NaN"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "Removed RescaleSlope",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                None,
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "Slope 1->1000 on zero slice",
            &zero_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1000"),
                "ms",
                true,
                &[],
            ),
            1e-3,
        ),
        (
            "BitsStored/HighBit 16/15->12/11",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                12,
                11,
                Some("1"),
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "Modality MR->OT",
            &base_dcm,
            build_vec_dcm(
                "OT",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "IssuerOfPatientID changed",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "OTHER_HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "SpacingBetweenSlices 1->9",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("9"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &[],
            ),
            1e-3,
        ),
        (
            "StudyTime added",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &elem(0x0008, 0x0030, b"TM", b"120000"),
            ),
            1e-3,
        ),
        (
            "ReferringPhysicianName added",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &elem(0x0008, 0x0090, b"PN", b"DR^SMITH"),
            ),
            1e-3,
        ),
        (
            "LossyImageCompression added",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &elem(0x0028, 0x2110, b"CS", b"01"),
            ),
            1e-3,
        ),
        (
            "PixelPaddingValue added",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &elem(0x0028, 0x0120, b"US", &0u16.to_le_bytes()),
            ),
            1e-3,
        ),
        (
            "WindowCenter added",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &elem(0x0028, 0x1050, b"DS", b"500"),
            ),
            1e-3,
        ),
        (
            "RealWorldValueMappingSequence added",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "1\\0\\0\\0\\1\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &elem(0x0040, 0x9096, b"SQ", &[]),
            ),
            1e-3,
        ),
        (
            "25 deg rotation under geomTolMm=0.5",
            &base_dcm,
            build_vec_dcm(
                "MR",
                "HOSP",
                Some("1"),
                Some("1"),
                "0.9063\\0.4226\\0\\-0.4226\\0.9063\\0",
                16,
                15,
                Some("1"),
                "ms",
                false,
                &[],
            ),
            0.5,
        ),
    ];
    for (label, sealed, remote, geom_tol) in cases {
        let cmp = compare_read_back(sealed, &remote, &[], 1e-3, geom_tol);
        assert!(
            !cmp.verified,
            "case '{label}' must fail read-back verification"
        );
        assert!(
            !cmp.escalations.is_empty(),
            "case '{label}' must record an escalation"
        );
    }

    // Round 2 vectors: SourceImageSequence structural integrity, dropped required pixel
    // attributes (BitsAllocated / SamplesPerPixel / PixelRepresentation), empty numeric tag,
    // zero remote free-text echo on parse error, and permitted coercion on StudyTime/WindowCenter!
    let make_sq = |items: &[Vec<u8>]| -> Vec<u8> {
        let mut body = Vec::new();
        for item in items {
            body.extend_from_slice(&0xFFFEu16.to_le_bytes());
            body.extend_from_slice(&0xE000u16.to_le_bytes());
            body.extend_from_slice(&(item.len() as u32).to_le_bytes());
            body.extend_from_slice(item);
        }
        elem(0x0008, 0x2112, b"SQ", &body)
    };
    let mr_item = [
        elem(0x0008, 0x1150, b"UI", b"1.2.840.10008.5.1.4.1.1.4"),
        elem(0x0008, 0x1155, b"UI", b"1.2.826.0.1.3680043.10.900.9.1"),
    ]
    .concat();
    let ct_item = [
        elem(0x0008, 0x1150, b"UI", b"1.2.840.10008.5.1.4.1.1.2"),
        elem(0x0008, 0x1155, b"UI", b"1.2.826.0.1.3680043.10.900.9.1"),
    ]
    .concat();
    let no_class_item = elem(0x0008, 0x1155, b"UI", b"1.2.826.0.1.3680043.10.900.9.1");
    let frame_item = [mr_item.clone(), elem(0x0008, 0x1160, b"IS", b"1")].concat();
    let with_src_sq = |items: &[Vec<u8>]| {
        build_vec_dcm(
            "MR",
            "HOSP",
            Some("1"),
            Some("1"),
            "1\\0\\0\\0\\1\\0",
            16,
            15,
            Some("1"),
            "ms",
            false,
            &make_sq(items),
        )
    };
    let sealed_with_sq = with_src_sq(std::slice::from_ref(&mr_item));
    for (label, remote) in [
        (
            "SourceImageSequence ReferencedSOPClassUID MR->CT",
            with_src_sq(&[ct_item]),
        ),
        (
            "SourceImageSequence ReferencedSOPClassUID removed",
            with_src_sq(&[no_class_item]),
        ),
        (
            "SourceImageSequence ReferencedFrameNumber added",
            with_src_sq(&[frame_item]),
        ),
        (
            "SourceImageSequence duplicated item",
            with_src_sq(&[mr_item.clone(), mr_item]),
        ),
    ] {
        let cmp = compare_read_back(&sealed_with_sq, &remote, &[], 1e-3, 1e-3);
        assert!(!cmp.verified, "{label} must escalate");
        assert!(
            cmp.escalations
                .iter()
                .any(|e| e.attribute == "SourceImageSequence"),
            "{label} must escalate SourceImageSequence: {:?}",
            cmp.escalations
        );
    }

    // Empty numeric tag (SliceThickness = "") must escalate!
    let empty_st = build_vec_dcm(
        "MR",
        "HOSP",
        Some(""),
        Some("1"),
        "1\\0\\0\\0\\1\\0",
        16,
        15,
        Some("1"),
        "ms",
        false,
        &[],
    );
    let cmp_empty_st = compare_read_back(&base_dcm, &empty_st, &[], 1e-3, 1e-3);
    assert!(!cmp_empty_st.verified, "empty SliceThickness must escalate");

    // Dropping BitsAllocated, SamplesPerPixel, or PixelRepresentation must escalate even though parser defaults match!
    for (label, drop_tag) in [
        ("BitsAllocated dropped", (0x0028u16, 0x0100u16)),
        ("SamplesPerPixel dropped", (0x0028u16, 0x0002u16)),
        ("PixelRepresentation dropped", (0x0028u16, 0x0103u16)),
    ] {
        let needle = [
            drop_tag.0.to_le_bytes()[0],
            drop_tag.0.to_le_bytes()[1],
            drop_tag.1.to_le_bytes()[0],
            drop_tag.1.to_le_bytes()[1],
            b'U',
            b'S',
            2,
            0,
        ];
        let pos = base_dcm
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("tag must exist in base_dcm");
        let mut stripped = Vec::with_capacity(base_dcm.len() - 10);
        stripped.extend_from_slice(&base_dcm[..pos]);
        stripped.extend_from_slice(&base_dcm[pos + 10..]);
        let cmp = compare_read_back(&base_dcm, &stripped, &[], 1e-3, 1e-3);
        assert!(!cmp.verified, "{label} must fail read-back verification");
    }

    // Unsupported SpecificCharacterSet must NOT echo remote value!
    let bad_cs = build_vec_dcm(
        "MR",
        "HOSP",
        Some("1"),
        Some("1"),
        "1\\0\\0\\0\\1\\0",
        16,
        15,
        Some("1"),
        "ms",
        false,
        &elem(0x0008, 0x0005, b"CS", b"SECRET_PHI_CHARSET"),
    );
    let cmp_cs = compare_read_back(&base_dcm, &bad_cs, &[], 1e-3, 1e-3);
    assert!(!cmp_cs.verified);
    assert!(
        !format!("{cmp_cs:?}").contains("SECRET_PHI_CHARSET"),
        "parse error must not echo remote SpecificCharacterSet"
    );

    // Explicitly allowlisted StudyTime + WindowCenter pass as permitted coercions!
    let coerced_extra = [
        elem(0x0008, 0x0030, b"TM", b"120000"),
        elem(0x0028, 0x1050, b"DS", b"500"),
    ]
    .concat();
    let coerced_dcm = build_vec_dcm(
        "MR",
        "HOSP",
        Some("1"),
        Some("1"),
        "1\\0\\0\\0\\1\\0",
        16,
        15,
        Some("1"),
        "ms",
        false,
        &coerced_extra,
    );
    let cmp_allowed = compare_read_back(
        &base_dcm,
        &coerced_dcm,
        &["StudyTime".into(), "WindowCenter".into()],
        1e-3,
        1e-3,
    );
    assert!(
        cmp_allowed.verified,
        "allowlisted StudyTime/WindowCenter should verify cleanly"
    );
    assert_eq!(cmp_allowed.coercions.len(), 2);

    let bad_units = build_vec_dcm(
        "MR",
        "HOSP",
        Some("1"),
        Some("1"),
        "1\\0\\0\\0\\1\\0",
        16,
        15,
        Some("1"),
        "SECRET_PHI_TEXT",
        false,
        &[],
    );
    let cmp_units = compare_read_back(&base_dcm, &bad_units, &[], 1e-3, 1e-3);
    assert!(!cmp_units.verified);
    let serialized_units = format!("{cmp_units:?}");
    assert!(
        !serialized_units.contains("SECRET_PHI_TEXT"),
        "RescaleType detail must not echo remote text"
    );

    // 2. Owner disconnect during verify_query MUST pause delivery and fire ZERO outbound read-back calls!
    let dir = tempfile::tempdir().unwrap();
    let mut pcfg = pacs_config("r3", 20_000_000, 64);
    pcfg.nodes[0].verification = vec![VerificationMethod::Query, VerificationMethod::ReadBack];
    pcfg.nodes[0].viewer_product = Some(compute_server::pacs::config::ProductRecord {
        name: "Orthanc Stone Web Viewer".into(),
        version: "25.6.3".into(),
    });
    let scfg = serve_config(dir.path().to_path_buf(), false, pcfg);
    let running = server::start(scfg).await.unwrap();
    let base = running.base_url("http");
    let http = reqwest::Client::new();
    let (token, owner) = pair(&http, &base).await;
    let pacs = running.pacs.as_ref().unwrap().clone();
    pacs.grant_owner(OwnerGrant {
        owner: owner.clone(),
        principal: "clinic-principal".into(),
        node_id: "lab".into(),
        operations: vec![
            PacsOperation::Search,
            PacsOperation::Retrieve,
            PacsOperation::Store,
        ],
        output_families: vec!["derivedMR".into()],
        study_scope: StudyScope {
            allow_all_studies: true,
            ..Default::default()
        },
        granted_by: "ops".into(),
        granted_at: "2026-01-01T00:00:00Z".into(),
    })
    .unwrap();
    let mem: std::sync::Arc<MemoryPacs> = pacs.memory_backend("lab").unwrap();
    let study_uid = "1.2.826.0.1.3680043.10.350.1";
    let series_uid = "1.2.826.0.1.3680043.10.350.2";
    let src_sop = "1.2.826.0.1.3680043.10.350.3.1";
    mem.insert_remote(make_mr(
        "PAT001", study_uid, series_uid, src_sop, 1, 0.0, None, false,
    ))
    .unwrap();

    let search: Value = http
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "auth-recheck-search")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r3", "filters": { "patientId": "PAT001" } }))
        .send().await.unwrap().json().await.unwrap();
    let sid = search["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap()
        .to_string();
    let ret_create: Value = http
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "auth-recheck-ret")
        .json(&json!({ "searchId": search["searchId"], "inputs": [{ "role": "uni", "seriesId": sid }] }))
        .send().await.unwrap().json().await.unwrap();
    let rid = ret_create["retrievalId"].as_str().unwrap().to_string();
    for _ in 0..40 {
        let r: Value = http
            .get(format!("{base}/api/v1/dicom/retrievals/{rid}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if r["status"] == "ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let pacs_for_hook = pacs.clone();
    let owner_for_hook = owner.clone();
    mem.set_on_verify_query(Some(move |_sop: &str| {
        pacs_for_hook.on_owner_disconnected(&owner_for_hook);
    }));

    let exp: Value = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "auth-recheck-exp")
        .json(&json!({
            "retrievalId": rid, "nodeId": "lab", "profileRevision": "r3", "family": "derivedMR",
            "method": { "name": "easy-mp2rage", "version": "0.8" }, "resultDigest": "sha256:disconnect-rb",
            "mapping": { "spatialReferenceRole": "uni" }, "objectCount": 1
        }))
        .send().await.unwrap().json().await.unwrap();
    let exp_id = exp["exportId"].as_str().unwrap().to_string();
    let dcm = make_mr(
        "PAT001",
        study_uid,
        exp["seriesInstanceUid"].as_str().unwrap(),
        exp["slots"][0]["sopInstanceUid"].as_str().unwrap(),
        1,
        0.0,
        Some(src_sop),
        false,
    );
    assert_eq!(
        http.post(format!("{base}/api/v1/dicom/exports/{exp_id}/objects/0"))
            .bearer_auth(&token)
            .header("Content-Type", "application/dicom")
            .body(dcm)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let seal: Value = http
        .post(format!("{base}/api/v1/dicom/exports/{exp_id}/seal"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tx: Value = http
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "auth-recheck-tx")
        .json(&json!({ "exportId": exp_id, "manifestDigest": seal["manifestDigest"], "profileRevision": "r3" }))
        .send().await.unwrap().json().await.unwrap();
    let tid = tx["transferId"].as_str().unwrap().to_string();
    for _ in 0..80 {
        let all = pacs.list_all_transfers();
        if all
            .iter()
            .any(|t| t["transferId"] == tid && t["state"] == "paused")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(
        mem.read_back_calls(),
        0,
        "disconnect during verify_query must prevent all outbound readBack requests"
    );

    let err_paused = pacs.record_viewer_confirmation(
        &tid,
        "physicist-1",
        "Orthanc Stone Web Viewer",
        "25.6.3",
        true,
        true,
        true,
        true,
        "nope",
    );
    assert!(
        err_paused.is_err(),
        "paused transfer must not accept viewer confirmation"
    );

    mem.set_on_verify_query(None::<fn(&str)>);
    let (token2, owner2) = pair(&http, &base).await;
    pacs.grant_owner(OwnerGrant {
        owner: owner2.clone(),
        principal: "clinic-principal-2".into(),
        node_id: "lab".into(),
        operations: vec![
            PacsOperation::Search,
            PacsOperation::Retrieve,
            PacsOperation::Store,
        ],
        output_families: vec!["derivedMR".into()],
        study_scope: StudyScope {
            allow_all_studies: true,
            ..Default::default()
        },
        granted_by: "ops".into(),
        granted_at: "2026-01-01T00:00:00Z".into(),
    })
    .unwrap();
    let search2: Value = http
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&token2)
        .header("Idempotency-Key", "settle-search")
        .json(&json!({ "nodeId": "lab", "profileRevision": "r3", "filters": { "patientId": "PAT001" } }))
        .send().await.unwrap().json().await.unwrap();
    let sid2 = search2["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap()
        .to_string();
    let ret2_create: Value = http
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&token2)
        .header("Idempotency-Key", "settle-ret")
        .json(&json!({ "searchId": search2["searchId"], "inputs": [{ "role": "uni", "seriesId": sid2 }] }))
        .send().await.unwrap().json().await.unwrap();
    let rid2 = ret2_create["retrievalId"].as_str().unwrap().to_string();
    for _ in 0..40 {
        let r: Value = http
            .get(format!("{base}/api/v1/dicom/retrievals/{rid2}"))
            .bearer_auth(&token2)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if r["status"] == "ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let exp2: Value = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token2)
        .header("Idempotency-Key", "settle-exp")
        .json(&json!({
            "retrievalId": rid2, "nodeId": "lab", "profileRevision": "r3", "family": "derivedMR",
            "method": { "name": "easy-mp2rage", "version": "0.8" }, "resultDigest": "sha256:settle-rb",
            "mapping": { "spatialReferenceRole": "uni" }, "objectCount": 1
        }))
        .send().await.unwrap().json().await.unwrap();
    let exp2_id = exp2["exportId"].as_str().unwrap().to_string();
    let out_sop2 = exp2["slots"][0]["sopInstanceUid"]
        .as_str()
        .unwrap()
        .to_string();
    let dcm2 = make_mr(
        "PAT001",
        study_uid,
        exp2["seriesInstanceUid"].as_str().unwrap(),
        &out_sop2,
        1,
        0.0,
        Some(src_sop),
        false,
    );
    assert_eq!(
        http.post(format!("{base}/api/v1/dicom/exports/{exp2_id}/objects/0"))
            .bearer_auth(&token2)
            .header("Content-Type", "application/dicom")
            .body(dcm2.clone())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let seal2: Value = http
        .post(format!("{base}/api/v1/dicom/exports/{exp2_id}/seal"))
        .bearer_auth(&token2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    mem.set_store_behavior(MemoryStoreBehavior::UnknownSlot(0));
    let tx2: Value = http
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&token2)
        .header("Idempotency-Key", "settle-tx")
        .json(&json!({ "exportId": exp2_id, "manifestDigest": seal2["manifestDigest"], "profileRevision": "r3" }))
        .send().await.unwrap().json().await.unwrap();
    let tid2 = tx2["transferId"].as_str().unwrap().to_string();
    for _ in 0..80 {
        let s: Value = http
            .get(format!("{base}/api/v1/dicom/transfers/{tid2}"))
            .bearer_auth(&token2)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if s["state"] == "unknown" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    // Transient read-back failure (remote instance temporarily absent) -> retryable=true;
    // restoring remote instance and retrying settles complete=true and clears stale warning!
    let settled = pacs
        .record_slot_evidence(
            &tid2,
            0,
            compute_server::pacs::store::SlotTransferStatus::Accepted,
            "ops-1",
            "verified on PACS",
        )
        .unwrap();
    assert_eq!(settled["state"], "accepted");
    assert!(settled["verification"]["readBack"].is_null());

    // First retry while remote instance is missing -> transient ReadBackRetrieve (retryable=true).
    mem.remove_remote(&out_sop2);
    mem.set_store_behavior(MemoryStoreBehavior::AcceptAll);
    let retry_miss = http
        .post(format!("{base}/api/v1/dicom/transfers/{tid2}/retry"))
        .bearer_auth(&token2)
        .header("Idempotency-Key", "settle-retry-rb-miss")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_miss.status(), StatusCode::ACCEPTED);
    let mut miss_rb = Value::Null;
    for _ in 0..80 {
        let s: Value = http
            .get(format!("{base}/api/v1/dicom/transfers/{tid2}"))
            .bearer_auth(&token2)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if s["state"] == "accepted" && s["verification"]["readBack"].is_object() {
            miss_rb = s;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(miss_rb["verification"]["readBack"]["complete"], false);
    assert_eq!(miss_rb["verification"]["readBack"]["retryable"], true);

    // Restore remote instance and retry -> succeeds with complete=true, retryable=false, warning cleared!
    mem.insert_remote(dcm2).unwrap();
    let retry_resp = http
        .post(format!("{base}/api/v1/dicom/transfers/{tid2}/retry"))
        .bearer_auth(&token2)
        .header("Idempotency-Key", "settle-retry-rb")
        .send()
        .await
        .unwrap();
    assert_eq!(retry_resp.status(), StatusCode::ACCEPTED);
    let mut verified_rb = Value::Null;
    for _ in 0..80 {
        let s: Value = http
            .get(format!("{base}/api/v1/dicom/transfers/{tid2}"))
            .bearer_auth(&token2)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if s["state"] == "accepted" && s["verification"]["readBack"]["complete"] == true {
            verified_rb = s;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(verified_rb["verification"]["readBack"]["complete"], true);
    assert_eq!(verified_rb["verification"]["readBack"]["retryable"], false);
    assert!(
        !verified_rb["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("read-back")),
        "stale read-back warning must clear once retry succeeds"
    );

    let wrong_viewer = pacs.record_viewer_confirmation(
        &tid2,
        "physicist-1",
        "Wrong Viewer",
        "0.0",
        true,
        true,
        true,
        true,
        "bad",
    );
    assert!(
        wrong_viewer.is_err(),
        "mismatched viewerProduct/version must be rejected"
    );

    let ok_viewer = pacs
        .record_viewer_confirmation(
            &tid2,
            "physicist-1",
            "Orthanc Stone Web Viewer",
            "25.6.3",
            true,
            true,
            true,
            false,
            "partial units",
        )
        .unwrap();
    assert_eq!(ok_viewer["verification"]["viewer"]["complete"], false);
    assert_eq!(ok_viewer["verification"]["viewer"]["unitsVerified"], false);

    let audit_text = std::fs::read_to_string(pacs.audit_path()).unwrap();
    assert!(audit_text.contains("\"action\":\"delivery-viewer-confirmed\""));
    assert!(audit_text.contains("\"viewerProduct\":\"Orthanc Stone Web Viewer\""));
    assert!(audit_text.contains("\"unitsVerified\":false"));

    assert_eq!(
        http.delete(format!("{base}/api/v1/dicom/exports/{exp2_id}"))
            .bearer_auth(&token2)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    let prot = pacs.protected_deliveries();
    let rec = prot
        .iter()
        .find(|r| r.transfer_id.as_deref() == Some(tid2.as_str()))
        .expect("protected delivery record must exist");
    assert_eq!(
        rec.viewer_confirmation.as_ref().unwrap()["viewerProduct"],
        "Orthanc Stone Web Viewer"
    );

    running.shutdown().await;
}

#[tokio::test]
async fn stage4_seg_and_sr_gating_validation_and_readback() {
    let vr_long: [&[u8; 2]; 12] = [
        b"OB", b"OD", b"OF", b"OL", b"OV", b"OW", b"SQ", b"SV", b"UC", b"UN", b"UR", b"UT",
    ];
    let push_el = |buf: &mut Vec<u8>, g: u16, e: u16, vr: &[u8; 2], data: &[u8]| {
        buf.extend_from_slice(&g.to_le_bytes());
        buf.extend_from_slice(&e.to_le_bytes());
        buf.extend_from_slice(vr);
        let pad = usize::from(data.len() % 2 == 1);
        let pad_byte = if vr == b"UI" || vr == b"OB" || vr == b"OW" {
            0u8
        } else {
            b' '
        };
        let total = data.len() + pad;
        if vr_long.contains(&vr) {
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&(total as u32).to_le_bytes());
        } else {
            buf.extend_from_slice(&(total as u16).to_le_bytes());
        }
        buf.extend_from_slice(data);
        if pad == 1 {
            buf.push(pad_byte);
        }
    };
    let wrap_item = |body: &[u8]| -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&0xFFFEu16.to_le_bytes());
        out.extend_from_slice(&0xE000u16.to_le_bytes());
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(body);
        out
    };
    let make_code_sq = |code: &str, scheme: &str, meaning: &str| -> Vec<u8> {
        let mut b = Vec::new();
        push_el(&mut b, 0x0008, 0x0100, b"SH", code.as_bytes());
        push_el(&mut b, 0x0008, 0x0102, b"SH", scheme.as_bytes());
        push_el(&mut b, 0x0008, 0x0104, b"LO", meaning.as_bytes());
        wrap_item(&b)
    };
    let make_part10 = |sop_class: &str, sop_uid: &str, ds: &[u8]| -> Vec<u8> {
        let mut meta = Vec::new();
        push_el(&mut meta, 0x0002, 0x0001, b"OB", &[0, 1]);
        push_el(&mut meta, 0x0002, 0x0002, b"UI", sop_class.as_bytes());
        push_el(&mut meta, 0x0002, 0x0003, b"UI", sop_uid.as_bytes());
        push_el(
            &mut meta,
            0x0002,
            0x0010,
            b"UI",
            TS_EXPLICIT_VR_LE.as_bytes(),
        );
        push_el(
            &mut meta,
            0x0002,
            0x0012,
            b"UI",
            b"1.2.826.0.1.3680043.10.1",
        );
        let mut out = vec![0u8; 128];
        out.extend_from_slice(b"DICM");
        push_el(
            &mut out,
            0x0002,
            0x0000,
            b"UL",
            &(meta.len() as u32).to_le_bytes(),
        );
        out.extend_from_slice(&meta);
        out.extend_from_slice(ds);
        out
    };

    // 1. Config validation enforces SOP class alignment and immutable read-back protection.
    let bad_seg_cfg = PacsConfig {
        limits: PacsLimits {
            owner_bytes: 50_000_000,
            installation_bytes: 100_000_000,
            max_instances: 64,
            retention_seconds: 3600,
            search_seconds: 300,
            max_search_results: 50,
            receiver_spool_bytes: 50_000_000,
        },
        audit: AuditPolicy {
            enabled: true,
            retention_days: 30,
            include_protected_identifiers: false,
        },
        cleanup: CleanupPolicy {
            enabled: true,
            duplicate_prevention_seconds: 3600,
            allow_protected_delivery_records: true,
        },
        nodes: vec![PacsNodeConfig {
            id: "bad-seg".into(),
            profile_revision: "r1".into(),
            destination_identity: "bad-seg".into(),
            destination_product: None,
            viewer_product: None,
            operations: vec![
                PacsOperation::Search,
                PacsOperation::Retrieve,
                PacsOperation::Store,
            ],
            output_families: vec!["seg".into()],
            verification: vec![VerificationMethod::Query],
            accepted_sop_classes: vec![SOP_MR_IMAGE_STORAGE.into()],
            accepted_transfer_syntaxes: vec![TS_EXPLICIT_VR_LE.into()],
            duplicate_policy: "ignore".into(),
            coercion_policy: "none".into(),
            allowed_coercions: vec![],
            pixel_tolerance: 1e-3,
            geometry_tolerance_mm: 1e-3,
            adapter: AdapterConfig::Memory {
                name: Some("bad-seg".into()),
            },
        }],
    };
    assert!(
        bad_seg_cfg.validate().is_err(),
        "outputFamily 'seg' without Segmentation Storage in acceptedSopClasses must be rejected"
    );

    let mut bad_coercion_cfg = bad_seg_cfg.clone();
    bad_coercion_cfg.nodes[0]
        .accepted_sop_classes
        .push(SOP_SEG_STORAGE.into());
    bad_coercion_cfg.nodes[0].coercion_policy = "allowlist".into();
    bad_coercion_cfg.nodes[0].allowed_coercions = vec!["SegmentSequence".into()];
    assert!(
        bad_coercion_cfg.validate().is_err(),
        "SegmentSequence must be immutable and rejected in allowedCoercions"
    );

    let mut bad_sr_coercion_cfg = bad_seg_cfg.clone();
    bad_sr_coercion_cfg.nodes[0].output_families = vec!["sr".into()];
    bad_sr_coercion_cfg.nodes[0].accepted_sop_classes = vec![SOP_COMPREHENSIVE_SR_STORAGE.into()];
    bad_sr_coercion_cfg.nodes[0].coercion_policy = "allowlist".into();
    bad_sr_coercion_cfg.nodes[0].allowed_coercions = vec!["ContentSequence".into()];
    assert!(
        bad_sr_coercion_cfg.validate().is_err(),
        "ContentSequence must be immutable and rejected in allowedCoercions"
    );

    // 2. Start server with two nodes: `mr-only` (derivedMR only) and `seg-sr` (derivedMR + seg + sr).
    let tmp = tempfile::tempdir().unwrap();
    let cfg = PacsConfig {
        limits: bad_seg_cfg.limits.clone(),
        audit: bad_seg_cfg.audit.clone(),
        cleanup: bad_seg_cfg.cleanup.clone(),
        nodes: vec![
            PacsNodeConfig {
                id: "mr-only".into(),
                profile_revision: "r4-mr".into(),
                destination_identity: "mr-only".into(),
                destination_product: None,
                viewer_product: None,
                operations: vec![
                    PacsOperation::Search,
                    PacsOperation::Retrieve,
                    PacsOperation::Store,
                ],
                output_families: vec!["derivedMR".into()],
                verification: vec![VerificationMethod::Query, VerificationMethod::ReadBack],
                accepted_sop_classes: vec![SOP_MR_IMAGE_STORAGE.into()],
                accepted_transfer_syntaxes: vec![
                    TS_EXPLICIT_VR_LE.into(),
                    TS_IMPLICIT_VR_LE.into(),
                ],
                duplicate_policy: "ignore".into(),
                coercion_policy: "none".into(),
                allowed_coercions: vec![],
                pixel_tolerance: 1e-3,
                geometry_tolerance_mm: 1e-3,
                adapter: AdapterConfig::Memory {
                    name: Some("s4-shared".into()),
                },
            },
            PacsNodeConfig {
                id: "seg-sr".into(),
                profile_revision: "r4-full".into(),
                destination_identity: "seg-sr".into(),
                destination_product: None,
                viewer_product: None,
                operations: vec![
                    PacsOperation::Search,
                    PacsOperation::Retrieve,
                    PacsOperation::Store,
                ],
                output_families: vec!["derivedMR".into(), "seg".into(), "sr".into()],
                verification: vec![VerificationMethod::Query, VerificationMethod::ReadBack],
                accepted_sop_classes: vec![
                    SOP_MR_IMAGE_STORAGE.into(),
                    SOP_SEG_STORAGE.into(),
                    SOP_COMPREHENSIVE_SR_STORAGE.into(),
                    SOP_ENHANCED_SR_STORAGE.into(),
                ],
                accepted_transfer_syntaxes: vec![
                    TS_EXPLICIT_VR_LE.into(),
                    TS_IMPLICIT_VR_LE.into(),
                ],
                duplicate_policy: "ignore".into(),
                coercion_policy: "none".into(),
                allowed_coercions: vec![],
                pixel_tolerance: 1e-3,
                geometry_tolerance_mm: 1e-3,
                adapter: AdapterConfig::Memory {
                    name: Some("s4-shared".into()),
                },
            },
        ],
    };
    let cfg_path = tmp.path().join("pacs.json");
    std::fs::write(&cfg_path, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
    let mut scfg = serve_config(tmp.path().to_path_buf(), false, cfg.clone());
    scfg.pacs_config_path = Some(cfg_path.clone());
    let running = server::start(scfg).await.unwrap();
    let pacs = running.pacs.clone().unwrap();
    let base = running.base_url("http");
    let http = reqwest::Client::new();

    // Seed 2 MR slices into the shared memory PACS.
    let study_uid = "1.2.826.0.1.3680043.10.400.1";
    let series_uid = "1.2.826.0.1.3680043.10.400.2";
    let sop1 = "1.2.826.0.1.3680043.10.400.3.1";
    let sop2 = "1.2.826.0.1.3680043.10.400.3.2";
    let mem = pacs.memory_backend("s4-shared").unwrap();
    mem.insert_remote(make_mr(
        "PAT400", study_uid, series_uid, sop1, 1, 0.0, None, false,
    ))
    .unwrap();
    mem.insert_remote(make_mr(
        "PAT400", study_uid, series_uid, sop2, 2, 1.0, None, false,
    ))
    .unwrap();

    let (token, owner) = pair(&http, &base).await;
    pacs.grant_owner(OwnerGrant {
        owner: owner.clone(),
        principal: "p-s4".into(),
        node_id: "mr-only".into(),
        operations: vec![
            PacsOperation::Search,
            PacsOperation::Retrieve,
            PacsOperation::Store,
        ],
        output_families: vec!["derivedMR".into()],
        study_scope: StudyScope {
            allow_all_studies: true,
            ..Default::default()
        },
        granted_at: "2026-12-16T00:00:00Z".into(),
        granted_by: "op".into(),
    })
    .unwrap();
    pacs.grant_owner(OwnerGrant {
        owner: owner.clone(),
        principal: "p-s4".into(),
        node_id: "seg-sr".into(),
        operations: vec![
            PacsOperation::Search,
            PacsOperation::Retrieve,
            PacsOperation::Store,
        ],
        output_families: vec!["derivedMR".into(), "seg".into(), "sr".into()],
        study_scope: StudyScope {
            allow_all_studies: true,
            ..Default::default()
        },
        granted_at: "2026-12-16T00:00:00Z".into(),
        granted_by: "op".into(),
    })
    .unwrap();

    // Search & retrieve on `seg-sr`.
    let search_res: Value = http
        .post(format!("{base}/api/v1/dicom/searches"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "search-s4")
        .json(&json!({
            "nodeId": "seg-sr",
            "profileRevision": "r4-full",
            "filters": { "patientId": "PAT400" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let search_id = search_res["searchId"].as_str().unwrap();
    let series_id = search_res["studies"][0]["series"][0]["seriesId"]
        .as_str()
        .unwrap();
    let ret_res: Value = http
        .post(format!("{base}/api/v1/dicom/retrievals"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "ret-s4")
        .json(&json!({
            "searchId": search_id,
            "inputs": [{ "role": "image", "seriesId": series_id }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ret_id = ret_res["retrievalId"].as_str().unwrap();
    for _ in 0..40 {
        let det: Value = http
            .get(format!("{base}/api/v1/dicom/retrievals/{ret_id}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if det["status"] == "ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 3. Capability gating: `mr-only` MUST reject both `seg` and `sr` with 403!
    for fam in ["seg", "sr"] {
        let r = http
            .post(format!("{base}/api/v1/dicom/exports"))
            .bearer_auth(&token)
            .header("Idempotency-Key", format!("forbid-{fam}"))
            .json(&json!({
                "retrievalId": ret_id,
                "nodeId": "mr-only",
                "profileRevision": "r4-mr",
                "family": fam,
                "method": { "app": "brain-extraction" },
                "resultDigest": "d-forbid",
                "mapping": { "spatialReferenceRole": "image" },
                "objectCount": 1
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            StatusCode::FORBIDDEN,
            "derivedMR-only node must reject family '{fam}'"
        );
    }

    // 4. Reserve & build a valid 2-frame BINARY DICOM SEG on `seg-sr`.
    let seg_res: Value = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "exp-seg-1")
        .json(&json!({
            "retrievalId": ret_id,
            "nodeId": "seg-sr",
            "profileRevision": "r4-full",
            "family": "seg",
            "method": { "app": "brain-extraction", "version": "0.6" },
            "resultDigest": "seg-digest-1",
            "mapping": { "spatialReferenceRole": "image" },
            "objectCount": 1
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let seg_exp_id = seg_res["exportId"].as_str().unwrap();
    let seg_series_uid = seg_res["seriesInstanceUid"].as_str().unwrap();
    let seg_sop_uid = seg_res["slots"][0]["sopInstanceUid"].as_str().unwrap();
    assert!(
        seg_res["createdAt"].as_str().is_some_and(|s| !s.is_empty()),
        "export reservation must return persisted createdAt timestamp"
    );

    // Reserving an SR pointing to an UNSEALED SEG must fail with 409 Conflict!
    let unsealed_sr_res = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "exp-sr-unsealed-seg")
        .json(&json!({
            "retrievalId": ret_id,
            "nodeId": "seg-sr",
            "profileRevision": "r4-full",
            "family": "sr",
            "method": { "app": "brain-extraction", "version": "0.6" },
            "resultDigest": "sr-unsealed-1",
            "mapping": { "spatialReferenceRole": "image", "referencedExportId": seg_exp_id },
            "objectCount": 1
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        unsealed_sr_res.status(),
        StatusCode::CONFLICT,
        "SR cannot bind to an unsealed SEG reservation"
    );

    let build_seg = |for_uid: &str,
                     src_sop1: &str,
                     px_bytes: &[u8],
                     content_dt: Option<(&str, &str)>,
                     seg_num: u16,
                     slice_thickness: &str,
                     second_dim_idx: u32|
     -> Vec<u8> {
        let mut ds = Vec::new();
        push_el(&mut ds, 0x0008, 0x0008, b"CS", b"DERIVED\\PRIMARY");
        push_el(&mut ds, 0x0008, 0x0016, b"UI", SOP_SEG_STORAGE.as_bytes());
        push_el(&mut ds, 0x0008, 0x0018, b"UI", seg_sop_uid.as_bytes());
        if let Some((dt, tm)) = content_dt {
            push_el(&mut ds, 0x0008, 0x0023, b"DA", dt.as_bytes());
            push_el(&mut ds, 0x0008, 0x0033, b"TM", tm.as_bytes());
        }
        push_el(&mut ds, 0x0008, 0x0050, b"SH", b"ACC001");
        push_el(&mut ds, 0x0008, 0x0060, b"CS", b"SEG");
        push_el(&mut ds, 0x0008, 0x0070, b"LO", b"Neurodesk");
        push_el(&mut ds, 0x0008, 0x103E, b"LO", b"Brain mask");
        push_el(&mut ds, 0x0008, 0x1090, b"LO", b"brain-extraction");
        // ReferencedSeriesSequence (0008,1115)
        let mut ref_insts = Vec::new();
        for u in [src_sop1, sop2] {
            let mut it = Vec::new();
            push_el(
                &mut it,
                0x0008,
                0x1150,
                b"UI",
                SOP_MR_IMAGE_STORAGE.as_bytes(),
            );
            push_el(&mut it, 0x0008, 0x1155, b"UI", u.as_bytes());
            ref_insts.extend_from_slice(&wrap_item(&it));
        }
        let mut ref_ser_item = Vec::new();
        push_el(&mut ref_ser_item, 0x0008, 0x114A, b"SQ", &ref_insts);
        push_el(
            &mut ref_ser_item,
            0x0020,
            0x000E,
            b"UI",
            series_uid.as_bytes(),
        );
        push_el(&mut ds, 0x0008, 0x1115, b"SQ", &wrap_item(&ref_ser_item));
        push_el(&mut ds, 0x0010, 0x0010, b"PN", b"DOE^JANE");
        push_el(&mut ds, 0x0010, 0x0020, b"LO", b"PAT400");
        push_el(&mut ds, 0x0010, 0x0021, b"LO", b"HOSP");
        push_el(&mut ds, 0x0010, 0x0030, b"DA", b"19800101");
        push_el(&mut ds, 0x0010, 0x0040, b"CS", b"F");
        push_el(&mut ds, 0x0018, 0x1000, b"LO", b"ND-01");
        push_el(&mut ds, 0x0018, 0x1020, b"LO", b"brain-extraction 0.6");
        push_el(&mut ds, 0x0020, 0x000D, b"UI", study_uid.as_bytes());
        push_el(&mut ds, 0x0020, 0x000E, b"UI", seg_series_uid.as_bytes());
        push_el(&mut ds, 0x0020, 0x0011, b"IS", b"9010");
        push_el(&mut ds, 0x0020, 0x0013, b"IS", b"1");
        push_el(&mut ds, 0x0020, 0x0052, b"UI", for_uid.as_bytes());
        push_el(&mut ds, 0x0028, 0x0002, b"US", &1u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x0004, b"CS", b"MONOCHROME2");
        push_el(&mut ds, 0x0028, 0x0008, b"IS", b"2");
        push_el(&mut ds, 0x0028, 0x0010, b"US", &4u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x0011, b"US", &4u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x0100, b"US", &1u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x0101, b"US", &1u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x0102, b"US", &0u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x0103, b"US", &0u16.to_le_bytes());
        push_el(&mut ds, 0x0028, 0x2110, b"CS", b"00");
        push_el(&mut ds, 0x0062, 0x0001, b"CS", b"BINARY");
        let mut seg_item = Vec::new();
        push_el(
            &mut seg_item,
            0x0062,
            0x0003,
            b"SQ",
            &make_code_sq("123037004", "SCT", "Anatomical Structure"),
        );
        push_el(&mut seg_item, 0x0062, 0x0004, b"US", &seg_num.to_le_bytes());
        push_el(&mut seg_item, 0x0062, 0x0005, b"LO", b"Brain");
        push_el(&mut seg_item, 0x0062, 0x0008, b"CS", b"AUTOMATIC");
        push_el(&mut seg_item, 0x0062, 0x0009, b"LO", b"BET");
        push_el(
            &mut seg_item,
            0x0062,
            0x000F,
            b"SQ",
            &make_code_sq("12738006", "SCT", "Brain"),
        );
        push_el(&mut ds, 0x0062, 0x0002, b"SQ", &wrap_item(&seg_item));
        push_el(&mut ds, 0x0070, 0x0080, b"CS", b"BRAIN_MASK");
        // SharedFunctionalGroupsSequence (5200,9229)
        let mut po_item = Vec::new();
        push_el(&mut po_item, 0x0020, 0x0037, b"DS", b"1\\0\\0\\0\\1\\0");
        let mut pm_item = Vec::new();
        push_el(
            &mut pm_item,
            0x0018,
            0x0050,
            b"DS",
            slice_thickness.as_bytes(),
        );
        push_el(&mut pm_item, 0x0028, 0x0030, b"DS", b"1\\1");
        let mut shared_item = Vec::new();
        push_el(
            &mut shared_item,
            0x0020,
            0x9116,
            b"SQ",
            &wrap_item(&po_item),
        );
        push_el(
            &mut shared_item,
            0x0028,
            0x9110,
            b"SQ",
            &wrap_item(&pm_item),
        );
        push_el(&mut ds, 0x5200, 0x9229, b"SQ", &wrap_item(&shared_item));
        // PerFrameFunctionalGroupsSequence (5200,9230)
        let mut pf_all = Vec::new();
        for (idx, (src_u, z_str)) in [(src_sop1, "0\\0\\0.000"), (sop2, "0\\0\\1.000")]
            .iter()
            .enumerate()
        {
            let mut src_it = Vec::new();
            push_el(
                &mut src_it,
                0x0008,
                0x1150,
                b"UI",
                SOP_MR_IMAGE_STORAGE.as_bytes(),
            );
            push_el(&mut src_it, 0x0008, 0x1155, b"UI", src_u.as_bytes());
            push_el(&mut src_it, 0x0028, 0x135A, b"CS", b"YES");
            let mut deriv_it = Vec::new();
            push_el(&mut deriv_it, 0x0008, 0x2112, b"SQ", &wrap_item(&src_it));
            let rank = if idx == 0 { 1u32 } else { second_dim_idx };
            let mut fc_it = Vec::new();
            let mut dim_vals = Vec::with_capacity(8);
            dim_vals.extend_from_slice(&(seg_num as u32).to_le_bytes());
            dim_vals.extend_from_slice(&rank.to_le_bytes());
            push_el(&mut fc_it, 0x0020, 0x9057, b"UL", &rank.to_le_bytes());
            push_el(&mut fc_it, 0x0020, 0x9157, b"UL", &dim_vals);
            let mut pp_it = Vec::new();
            push_el(&mut pp_it, 0x0020, 0x0032, b"DS", z_str.as_bytes());
            let mut sid_it = Vec::new();
            push_el(&mut sid_it, 0x0062, 0x000B, b"US", &seg_num.to_le_bytes());
            let mut pf_it = Vec::new();
            push_el(&mut pf_it, 0x0008, 0x9124, b"SQ", &wrap_item(&deriv_it));
            push_el(&mut pf_it, 0x0020, 0x9111, b"SQ", &wrap_item(&fc_it));
            push_el(&mut pf_it, 0x0020, 0x9113, b"SQ", &wrap_item(&pp_it));
            push_el(&mut pf_it, 0x0062, 0x000A, b"SQ", &wrap_item(&sid_it));
            pf_all.extend_from_slice(&wrap_item(&pf_it));
        }
        push_el(&mut ds, 0x5200, 0x9230, b"SQ", &pf_all);
        push_el(&mut ds, 0x7FE0, 0x0010, b"OB", px_bytes);
        make_part10(SOP_SEG_STORAGE, seg_sop_uid, &ds)
    };

    // Reject SEG with wrong FrameOfReferenceUID, fabricated source SOP, missing/invalid ContentDate/Time,
    // non-contiguous SegmentNumber=5, wrong SliceThickness, or invalid DimensionIndexValues=99!
    for (label, bad_bytes) in [
        (
            "wrong FrameOfReferenceUID",
            build_seg(
                "1.2.999.wrong.for",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20261216", "120000")),
                1,
                "1",
                2,
            ),
        ),
        (
            "fabricated source SOP",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                "1.2.999.fake.sop",
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20261216", "120000")),
                1,
                "1",
                2,
            ),
        ),
        (
            "missing ContentDate/Time",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                None,
                1,
                "1",
                2,
            ),
        ),
        (
            "impossible ContentDate 20260230",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20260230", "120000")),
                1,
                "1",
                2,
            ),
        ),
        (
            "impossible ContentTime 250000",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20261216", "250000")),
                1,
                "1",
                2,
            ),
        ),
        (
            "non-contiguous SegmentNumber 5",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20261216", "120000")),
                5,
                "1",
                2,
            ),
        ),
        (
            "wrong SliceThickness",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20261216", "120000")),
                1,
                "9.5",
                2,
            ),
        ),
        (
            "invalid DimensionIndexValues=99",
            build_seg(
                "1.2.826.0.1.3680043.10.1.99",
                sop1,
                &[0x0F, 0x00, 0xF0, 0x00],
                Some(("20261216", "120000")),
                1,
                "1",
                99,
            ),
        ),
    ] {
        assert_eq!(
            http.post(format!(
                "{base}/api/v1/dicom/exports/{seg_exp_id}/objects/0"
            ))
            .bearer_auth(&token)
            .header("Content-Type", "application/dicom")
            .body(bad_bytes)
            .send()
            .await
            .unwrap()
            .status(),
            StatusCode::BAD_REQUEST,
            "SEG case '{label}' must be rejected with 400"
        );
    }

    // Valid SEG uploads and seals!
    let good_seg = build_seg(
        "1.2.826.0.1.3680043.10.1.99",
        sop1,
        &[0x0F, 0x00, 0xF0, 0x00],
        Some(("20261216", "120000")),
        1,
        "1",
        2,
    );
    assert_eq!(
        http.post(format!(
            "{base}/api/v1/dicom/exports/{seg_exp_id}/objects/0"
        ))
        .bearer_auth(&token)
        .header("Content-Type", "application/dicom")
        .body(good_seg.clone())
        .send()
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    let sealed_seg: Value = http
        .post(format!("{base}/api/v1/dicom/exports/{seg_exp_id}/seal"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tx_seg: Value = http
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "tx-seg-1")
        .json(&json!({
            "exportId": seg_exp_id,
            "manifestDigest": sealed_seg["manifestDigest"],
            "profileRevision": "r4-full"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tx_seg_id = tx_seg["transferId"].as_str().unwrap();
    let mut final_seg = Value::Null;
    for _ in 0..40 {
        let s: Value = http
            .get(format!("{base}/api/v1/dicom/transfers/{tx_seg_id}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if s["state"] == "accepted" {
            final_seg = s;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(final_seg["verification"]["readBack"]["complete"], true);
    assert_eq!(final_seg["verification"]["readBack"]["maxPixelDelta"], 0.0);
    assert_eq!(
        final_seg["verification"]["readBack"]["escalations"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // 5. Companion TID 1500 SR referencing `seg_exp_id`: reject missing SEG ref / non-UCUM, accept valid, escalate on readBack tamper!
    let sr_res: Value = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "exp-sr-1")
        .json(&json!({
            "retrievalId": ret_id,
            "nodeId": "seg-sr",
            "profileRevision": "r4-full",
            "family": "sr",
            "method": { "app": "brain-extraction", "version": "0.6" },
            "resultDigest": "sr-digest-1",
            "mapping": { "spatialReferenceRole": "image", "referencedExportId": seg_exp_id },
            "objectCount": 1
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sr_exp_id = sr_res["exportId"].as_str().unwrap();
    let sr_series_uid = sr_res["seriesInstanceUid"].as_str().unwrap();
    let sr_sop_uid = sr_res["slots"][0]["sopInstanceUid"].as_str().unwrap();

    let build_sr_for = |target_sr_series_uid: &str,
                        target_sr_sop_uid: &str,
                        include_seg_ref: bool,
                        unit_scheme: &str,
                        vol_val: f64,
                        fd_val: f64,
                        ref_seg_nums: Option<&[u16]>,
                        seg_ref_sop_class: &str,
                        content_dt: Option<(&str, &str)>,
                        include_obs_ctx: bool,
                        omit_sop2_from_evidence: bool|
     -> Vec<u8> {
        let mut ds = Vec::new();
        push_el(
            &mut ds,
            0x0008,
            0x0016,
            b"UI",
            SOP_COMPREHENSIVE_SR_STORAGE.as_bytes(),
        );
        push_el(&mut ds, 0x0008, 0x0018, b"UI", target_sr_sop_uid.as_bytes());
        if let Some((dt, tm)) = content_dt {
            push_el(&mut ds, 0x0008, 0x0023, b"DA", dt.as_bytes());
            push_el(&mut ds, 0x0008, 0x0033, b"TM", tm.as_bytes());
        }
        push_el(&mut ds, 0x0008, 0x0050, b"SH", b"ACC001");
        push_el(&mut ds, 0x0008, 0x0060, b"CS", b"SR");
        push_el(&mut ds, 0x0008, 0x0070, b"LO", b"Neurodesk");
        push_el(&mut ds, 0x0008, 0x103E, b"LO", b"Brain volume SR");
        push_el(&mut ds, 0x0010, 0x0010, b"PN", b"DOE^JANE");
        push_el(&mut ds, 0x0010, 0x0020, b"LO", b"PAT400");
        push_el(&mut ds, 0x0010, 0x0021, b"LO", b"HOSP");
        push_el(&mut ds, 0x0010, 0x0030, b"DA", b"19800101");
        push_el(&mut ds, 0x0010, 0x0040, b"CS", b"F");
        push_el(&mut ds, 0x0020, 0x000D, b"UI", study_uid.as_bytes());
        push_el(
            &mut ds,
            0x0020,
            0x000E,
            b"UI",
            target_sr_series_uid.as_bytes(),
        );
        push_el(&mut ds, 0x0020, 0x0011, b"IS", b"9020");
        push_el(&mut ds, 0x0020, 0x0013, b"IS", b"1");
        push_el(&mut ds, 0x0040, 0xA040, b"CS", b"CONTAINER");
        push_el(
            &mut ds,
            0x0040,
            0xA043,
            b"SQ",
            &make_code_sq("126000", "DCM", "Imaging Measurement Report"),
        );
        push_el(&mut ds, 0x0040, 0xA050, b"CS", b"SEPARATE");
        // CurrentRequestedProcedureEvidenceSequence (0040,A375)
        let mut mr_sops = Vec::new();
        let ev_mr_list: Vec<&str> = if omit_sop2_from_evidence {
            vec![sop1]
        } else {
            vec![sop1, sop2]
        };
        for u in ev_mr_list {
            let mut it = Vec::new();
            push_el(
                &mut it,
                0x0008,
                0x1150,
                b"UI",
                SOP_MR_IMAGE_STORAGE.as_bytes(),
            );
            push_el(&mut it, 0x0008, 0x1155, b"UI", u.as_bytes());
            mr_sops.extend_from_slice(&wrap_item(&it));
        }
        let mut ser_items = Vec::new();
        let mut mr_ser = Vec::new();
        push_el(&mut mr_ser, 0x0008, 0x1199, b"SQ", &mr_sops);
        push_el(&mut mr_ser, 0x0020, 0x000E, b"UI", series_uid.as_bytes());
        ser_items.extend_from_slice(&wrap_item(&mr_ser));
        if include_seg_ref {
            let mut seg_sop_it = Vec::new();
            push_el(
                &mut seg_sop_it,
                0x0008,
                0x1150,
                b"UI",
                SOP_SEG_STORAGE.as_bytes(),
            );
            push_el(
                &mut seg_sop_it,
                0x0008,
                0x1155,
                b"UI",
                seg_sop_uid.as_bytes(),
            );
            let mut seg_ser = Vec::new();
            push_el(&mut seg_ser, 0x0008, 0x1199, b"SQ", &wrap_item(&seg_sop_it));
            push_el(
                &mut seg_ser,
                0x0020,
                0x000E,
                b"UI",
                seg_series_uid.as_bytes(),
            );
            ser_items.extend_from_slice(&wrap_item(&seg_ser));
        }
        let mut ev_study = Vec::new();
        push_el(&mut ev_study, 0x0008, 0x1115, b"SQ", &ser_items);
        push_el(&mut ev_study, 0x0020, 0x000D, b"UI", study_uid.as_bytes());
        push_el(&mut ds, 0x0040, 0xA375, b"SQ", &wrap_item(&ev_study));
        push_el(&mut ds, 0x0040, 0xA491, b"CS", b"COMPLETE");
        push_el(&mut ds, 0x0040, 0xA493, b"CS", b"UNVERIFIED");
        let mut tpl = Vec::new();
        push_el(&mut tpl, 0x0008, 0x0105, b"CS", b"DCMR");
        push_el(&mut tpl, 0x0040, 0xDB00, b"CS", b"1500");
        push_el(&mut ds, 0x0040, 0xA504, b"SQ", &wrap_item(&tpl));
        // ContentSequence: TID 1500 observation context + Image Library + Imaging Measurements -> Measurement Group.
        let mut root_items = Vec::new();
        if include_obs_ctx {
            let mut lang = Vec::new();
            push_el(&mut lang, 0x0040, 0xA010, b"CS", b"HAS CONCEPT MOD");
            push_el(&mut lang, 0x0040, 0xA040, b"CS", b"CODE");
            push_el(
                &mut lang,
                0x0040,
                0xA043,
                b"SQ",
                &make_code_sq("121049", "DCM", "Language of Content Item and Descendants"),
            );
            push_el(
                &mut lang,
                0x0040,
                0xA168,
                b"SQ",
                &make_code_sq("en", "RFC5646", "English"),
            );
            root_items.extend_from_slice(&wrap_item(&lang));
            let mut obs_type = Vec::new();
            push_el(&mut obs_type, 0x0040, 0xA010, b"CS", b"HAS OBS CONTEXT");
            push_el(&mut obs_type, 0x0040, 0xA040, b"CS", b"CODE");
            push_el(
                &mut obs_type,
                0x0040,
                0xA043,
                b"SQ",
                &make_code_sq("121005", "DCM", "Observer Type"),
            );
            push_el(
                &mut obs_type,
                0x0040,
                0xA168,
                b"SQ",
                &make_code_sq("121007", "DCM", "Device"),
            );
            root_items.extend_from_slice(&wrap_item(&obs_type));
            let mut obs_name = Vec::new();
            push_el(&mut obs_name, 0x0040, 0xA010, b"CS", b"HAS OBS CONTEXT");
            push_el(&mut obs_name, 0x0040, 0xA040, b"CS", b"TEXT");
            push_el(
                &mut obs_name,
                0x0040,
                0xA043,
                b"SQ",
                &make_code_sq("121013", "DCM", "Device Observer Name"),
            );
            push_el(&mut obs_name, 0x0040, 0xA160, b"UT", b"brain-extraction");
            root_items.extend_from_slice(&wrap_item(&obs_name));
        }
        // Image Library referencing sop2 (catches out-of-evidence content citations when omit_sop2_from_evidence=true).
        let mut lib_ref = Vec::new();
        push_el(
            &mut lib_ref,
            0x0008,
            0x1150,
            b"UI",
            SOP_MR_IMAGE_STORAGE.as_bytes(),
        );
        push_el(&mut lib_ref, 0x0008, 0x1155, b"UI", sop2.as_bytes());
        let mut lib_img = Vec::new();
        push_el(&mut lib_img, 0x0008, 0x1199, b"SQ", &wrap_item(&lib_ref));
        push_el(&mut lib_img, 0x0040, 0xA010, b"CS", b"CONTAINS");
        push_el(&mut lib_img, 0x0040, 0xA040, b"CS", b"IMAGE");
        root_items.extend_from_slice(&wrap_item(&lib_img));

        let mut grp_items = Vec::new();
        let mut trk_id = Vec::new();
        push_el(&mut trk_id, 0x0040, 0xA010, b"CS", b"HAS OBS CONTEXT");
        push_el(&mut trk_id, 0x0040, 0xA040, b"CS", b"TEXT");
        push_el(
            &mut trk_id,
            0x0040,
            0xA043,
            b"SQ",
            &make_code_sq("112039", "DCM", "Tracking Identifier"),
        );
        push_el(&mut trk_id, 0x0040, 0xA160, b"UT", b"Brain");
        grp_items.extend_from_slice(&wrap_item(&trk_id));
        let mut trk_uid = Vec::new();
        push_el(&mut trk_uid, 0x0040, 0xA010, b"CS", b"HAS OBS CONTEXT");
        push_el(&mut trk_uid, 0x0040, 0xA040, b"CS", b"UIDREF");
        push_el(
            &mut trk_uid,
            0x0040,
            0xA043,
            b"SQ",
            &make_code_sq("112040", "DCM", "Tracking Unique Identifier"),
        );
        push_el(
            &mut trk_uid,
            0x0040,
            0xA124,
            b"UI",
            b"1.2.826.0.1.3680043.10.400.9.1",
        );
        grp_items.extend_from_slice(&wrap_item(&trk_uid));
        if include_seg_ref {
            let mut ref_sop = Vec::new();
            push_el(
                &mut ref_sop,
                0x0008,
                0x1150,
                b"UI",
                seg_ref_sop_class.as_bytes(),
            );
            push_el(&mut ref_sop, 0x0008, 0x1155, b"UI", seg_sop_uid.as_bytes());
            if let Some(nums) = ref_seg_nums {
                let mut raw = Vec::with_capacity(nums.len() * 2);
                for n in nums {
                    raw.extend_from_slice(&n.to_le_bytes());
                }
                push_el(&mut ref_sop, 0x0062, 0x000B, b"US", &raw);
            }
            let mut img_it = Vec::new();
            push_el(&mut img_it, 0x0008, 0x1199, b"SQ", &wrap_item(&ref_sop));
            push_el(&mut img_it, 0x0040, 0xA010, b"CS", b"CONTAINS");
            push_el(&mut img_it, 0x0040, 0xA040, b"CS", b"IMAGE");
            push_el(
                &mut img_it,
                0x0040,
                0xA043,
                b"SQ",
                &make_code_sq("121191", "DCM", "Referenced Segment"),
            );
            grp_items.extend_from_slice(&wrap_item(&img_it));
        }
        let mut mv = Vec::new();
        push_el(
            &mut mv,
            0x0040,
            0x08EA,
            b"SQ",
            &make_code_sq("mm3", unit_scheme, "cubic millimeter"),
        );
        push_el(&mut mv, 0x0040, 0xA161, b"FD", &fd_val.to_le_bytes());
        push_el(
            &mut mv,
            0x0040,
            0xA30A,
            b"DS",
            format!("{vol_val:.4}").as_bytes(),
        );
        let mut num_it = Vec::new();
        push_el(&mut num_it, 0x0040, 0xA010, b"CS", b"CONTAINS");
        push_el(&mut num_it, 0x0040, 0xA040, b"CS", b"NUM");
        push_el(
            &mut num_it,
            0x0040,
            0xA043,
            b"SQ",
            &make_code_sq("118565006", "SCT", "Volume"),
        );
        push_el(&mut num_it, 0x0040, 0xA300, b"SQ", &wrap_item(&mv));
        grp_items.extend_from_slice(&wrap_item(&num_it));

        let mut grp_container = Vec::new();
        push_el(&mut grp_container, 0x0040, 0xA010, b"CS", b"CONTAINS");
        push_el(&mut grp_container, 0x0040, 0xA040, b"CS", b"CONTAINER");
        push_el(
            &mut grp_container,
            0x0040,
            0xA043,
            b"SQ",
            &make_code_sq("125007", "DCM", "Measurement Group"),
        );
        push_el(&mut grp_container, 0x0040, 0xA050, b"CS", b"SEPARATE");
        push_el(&mut grp_container, 0x0040, 0xA730, b"SQ", &grp_items);

        let mut img_meas = Vec::new();
        push_el(&mut img_meas, 0x0040, 0xA010, b"CS", b"CONTAINS");
        push_el(&mut img_meas, 0x0040, 0xA040, b"CS", b"CONTAINER");
        push_el(
            &mut img_meas,
            0x0040,
            0xA043,
            b"SQ",
            &make_code_sq("126010", "DCM", "Imaging Measurements"),
        );
        push_el(&mut img_meas, 0x0040, 0xA050, b"CS", b"SEPARATE");
        push_el(
            &mut img_meas,
            0x0040,
            0xA730,
            b"SQ",
            &wrap_item(&grp_container),
        );
        root_items.extend_from_slice(&wrap_item(&img_meas));

        push_el(&mut ds, 0x0040, 0xA730, b"SQ", &root_items);
        make_part10(SOP_COMPREHENSIVE_SR_STORAGE, target_sr_sop_uid, &ds)
    };
    let build_sr = |include_seg_ref: bool,
                    unit_scheme: &str,
                    vol_val: f64,
                    fd_val: f64,
                    ref_seg_nums: Option<&[u16]>,
                    seg_ref_sop_class: &str,
                    content_dt: Option<(&str, &str)>,
                    include_obs_ctx: bool,
                    omit_sop2_from_evidence: bool| {
        build_sr_for(
            sr_series_uid,
            sr_sop_uid,
            include_seg_ref,
            unit_scheme,
            vol_val,
            fd_val,
            ref_seg_nums,
            seg_ref_sop_class,
            content_dt,
            include_obs_ctx,
            omit_sop2_from_evidence,
        )
    };

    // Reject missing SEG ref, non-UCUM unit, contradictory DS/FD, invalid/multi-valued/missing
    // ReferencedSegmentNumber, mislabelled SEG SOP class, missing/impossible ContentDate/Time,
    // missing observation context, and out-of-evidence IMAGE ref!
    for (label, bad_sr) in [
        (
            "missing SEG ref",
            build_sr(
                false,
                "UCUM",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "non-UCUM unit",
            build_sr(
                true,
                "FAKEUNIT",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "contradictory DS vs FD",
            build_sr(
                true,
                "UCUM",
                2.0,
                99.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "non-existent SegmentNumber 7",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[7]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "multi-valued ReferencedSegmentNumber [1, 999]",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[1, 999]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "missing ReferencedSegmentNumber on SEG ref",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                None,
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "SEG UID mislabelled as MR Image Storage",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                None,
                SOP_MR_IMAGE_STORAGE,
                Some(("20261216", "120500")),
                true,
                false,
            ),
        ),
        (
            "missing ContentDate/Time",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                None,
                true,
                false,
            ),
        ),
        (
            "impossible ContentDate 20260230",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20260230", "120500")),
                true,
                false,
            ),
        ),
        (
            "impossible ContentTime 250000",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20261216", "250000")),
                true,
                false,
            ),
        ),
        (
            "missing observation context",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                false,
                false,
            ),
        ),
        (
            "content image absent from evidence",
            build_sr(
                true,
                "UCUM",
                8.0,
                8.0,
                Some(&[1]),
                SOP_SEG_STORAGE,
                Some(("20261216", "120500")),
                true,
                true,
            ),
        ),
    ] {
        assert_eq!(
            http.post(format!("{base}/api/v1/dicom/exports/{sr_exp_id}/objects/0"))
                .bearer_auth(&token)
                .header("Content-Type", "application/dicom")
                .body(bad_sr)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST,
            "SR case '{label}' must be rejected with 400"
        );
    }

    // Upload valid SR, then simulate remote read-back tampering (mutated measurement value)!
    let good_sr = build_sr(
        true,
        "UCUM",
        8.0,
        8.0,
        Some(&[1]),
        SOP_SEG_STORAGE,
        Some(("20261216", "120500")),
        true,
        false,
    );
    let tampered_sr = build_sr(
        true,
        "UCUM",
        9.5,
        9.5,
        Some(&[1]),
        SOP_SEG_STORAGE,
        Some(("20261216", "120500")),
        true,
        false,
    );
    mem.set_store_transform(Some(move |_slot: usize, _bytes: &[u8]| tampered_sr.clone()));
    assert_eq!(
        http.post(format!("{base}/api/v1/dicom/exports/{sr_exp_id}/objects/0"))
            .bearer_auth(&token)
            .header("Content-Type", "application/dicom")
            .body(good_sr)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let sealed_sr: Value = http
        .post(format!("{base}/api/v1/dicom/exports/{sr_exp_id}/seal"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tx_sr: Value = http
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "tx-sr-1")
        .json(&json!({
            "exportId": sr_exp_id,
            "manifestDigest": sealed_sr["manifestDigest"],
            "profileRevision": "r4-full"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tx_sr_id = tx_sr["transferId"].as_str().unwrap();
    let mut final_sr = Value::Null;
    for _ in 0..40 {
        let s: Value = http
            .get(format!("{base}/api/v1/dicom/transfers/{tx_sr_id}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if s["state"] == "accepted" {
            final_sr = s;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(final_sr["verification"]["readBack"]["complete"], false);
    assert!(
        final_sr["verification"]["readBack"]["escalations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["attribute"] == "ContentSequence"),
        "tampered SR measurement on read-back must escalate ContentSequence"
    );

    // Also verify 1-bit SEG read-back tampering escalates PixelData directly!
    let mut flipped_seg = good_seg.clone();
    let last = flipped_seg.len() - 1;
    flipped_seg[last] ^= 0x01;
    let cmp =
        compute_server::pacs::dicom::compare_read_back(&good_seg, &flipped_seg, &[], 1e-3, 1e-3);
    assert!(!cmp.verified);
    assert_eq!(cmp.max_pixel_delta, 1.0);
    assert!(cmp.escalations.iter().any(|e| e.attribute == "PixelData"));

    // 6. Destination-identity binding for companion SEG:
    //    Reserve & seal a second SR on the original destinationIdentity, then retarget `seg-sr`
    //    to a new destinationIdentity (keeping the same nodeId and even the same profileRevision).
    //    Both delivering the pre-sealed SR (409) and reserving a new SR against the old SEG (400)
    //    must be rejected!
    let sr2_res: Value = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "exp-sr-dest-check")
        .json(&json!({
            "retrievalId": ret_id,
            "nodeId": "seg-sr",
            "profileRevision": "r4-full",
            "family": "sr",
            "method": { "app": "brain-extraction", "version": "0.6" },
            "resultDigest": "sr-digest-dest-check",
            "mapping": { "spatialReferenceRole": "image", "referencedExportId": seg_exp_id },
            "objectCount": 1
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sr2_exp_id = sr2_res["exportId"].as_str().unwrap();
    let sr2_bytes = build_sr_for(
        sr2_res["seriesInstanceUid"].as_str().unwrap(),
        sr2_res["slots"][0]["sopInstanceUid"].as_str().unwrap(),
        true,
        "UCUM",
        8.0,
        8.0,
        Some(&[1]),
        SOP_SEG_STORAGE,
        Some(("20261216", "120600")),
        true,
        false,
    );
    assert_eq!(
        http.post(format!(
            "{base}/api/v1/dicom/exports/{sr2_exp_id}/objects/0"
        ))
        .bearer_auth(&token)
        .header("Content-Type", "application/dicom")
        .body(sr2_bytes)
        .send()
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    let sealed_sr2: Value = http
        .post(format!("{base}/api/v1/dicom/exports/{sr2_exp_id}/seal"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Also create a third SR whose initial delivery fails on the original destinationIdentity,
    // so we can verify retry and operator-authorize are BOTH blocked once destinationIdentity changes.
    let sr3_res: Value = http
        .post(format!("{base}/api/v1/dicom/exports"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "exp-sr-retry-dest-check")
        .json(&json!({
            "retrievalId": ret_id,
            "nodeId": "seg-sr",
            "profileRevision": "r4-full",
            "family": "sr",
            "method": { "app": "brain-extraction", "version": "0.6" },
            "resultDigest": "sr-digest-retry-dest-check",
            "mapping": { "spatialReferenceRole": "image", "referencedExportId": seg_exp_id },
            "objectCount": 1
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sr3_exp_id = sr3_res["exportId"].as_str().unwrap();
    let sr3_bytes = build_sr_for(
        sr3_res["seriesInstanceUid"].as_str().unwrap(),
        sr3_res["slots"][0]["sopInstanceUid"].as_str().unwrap(),
        true,
        "UCUM",
        8.0,
        8.0,
        Some(&[1]),
        SOP_SEG_STORAGE,
        Some(("20261216", "120700")),
        true,
        false,
    );
    assert_eq!(
        http.post(format!(
            "{base}/api/v1/dicom/exports/{sr3_exp_id}/objects/0"
        ))
        .bearer_auth(&token)
        .header("Content-Type", "application/dicom")
        .body(sr3_bytes)
        .send()
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    let sealed_sr3: Value = http
        .post(format!("{base}/api/v1/dicom/exports/{sr3_exp_id}/seal"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    mem.set_store_transform(None::<fn(usize, &[u8]) -> Vec<u8>>);
    mem.set_store_behavior(MemoryStoreBehavior::RejectSlot(0));
    let tx_sr3: Value = http
        .post(format!("{base}/api/v1/dicom/transfers"))
        .bearer_auth(&token)
        .header("Idempotency-Key", "tx-sr3-initial")
        .json(&json!({
            "exportId": sr3_exp_id,
            "manifestDigest": sealed_sr3["manifestDigest"],
            "profileRevision": "r4-full"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tx_sr3_id = tx_sr3["transferId"].as_str().unwrap();
    let mut sr3_failed = false;
    for _ in 0..40 {
        let s: Value = http
            .get(format!("{base}/api/v1/dicom/transfers/{tx_sr3_id}"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if s["state"] == "failed" {
            sr3_failed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(sr3_failed, "initial sr3 delivery must reach failed state");
    mem.set_store_behavior(MemoryStoreBehavior::AcceptAll);

    let mut cfg_retargeted = cfg.clone();
    cfg_retargeted.nodes[1].destination_identity = "s4-seg-sr-replaced".into();
    std::fs::write(
        &cfg_path,
        serde_json::to_vec_pretty(&cfg_retargeted).unwrap(),
    )
    .unwrap();
    // Trigger config reload.
    assert_eq!(
        http.get(format!("{base}/api/v1/info"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    // Retrying the previously failed SR must pause & fail with 409 when destinationIdentity changed (even with unchanged profileRevision).
    assert_eq!(
        http.post(format!("{base}/api/v1/dicom/transfers/{tx_sr3_id}/retry"))
            .bearer_auth(&token)
            .header("Idempotency-Key", "retry-sr3-retargeted")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT,
        "retrying failed SR must pause with 409 when destinationIdentity changed"
    );
    let sr3_after_retry: Value = http
        .get(format!("{base}/api/v1/dicom/transfers/{tx_sr3_id}"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sr3_after_retry["state"], "paused");
    assert!(
        pacs.authorize_revision(tx_sr3_id, "op", "s4-seg-sr-replaced")
            .is_err(),
        "operator revision resume must reject delivery whose destinationIdentity changed"
    );
    // Transfer of pre-sealed SR must be rejected with 409 because companion SEG was not delivered to s4-seg-sr-replaced.
    assert_eq!(
        http.post(format!("{base}/api/v1/dicom/transfers"))
            .bearer_auth(&token)
            .header("Idempotency-Key", "tx-sr-retargeted")
            .json(&json!({
                "exportId": sr2_exp_id,
                "manifestDigest": sealed_sr2["manifestDigest"],
                "profileRevision": "r4-full"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT,
        "SR delivery must fail with 409 when node destinationIdentity changed since companion SEG delivery"
    );
    // Reserving a new SR pointing to the old destinationIdentity SEG must also fail with 400.
    assert_eq!(
        http.post(format!("{base}/api/v1/dicom/exports"))
            .bearer_auth(&token)
            .header("Idempotency-Key", "exp-sr-retargeted")
            .json(&json!({
                "retrievalId": ret_id,
                "nodeId": "seg-sr",
                "profileRevision": "r4-full",
                "family": "sr",
                "method": { "app": "brain-extraction", "version": "0.6" },
                "resultDigest": "sr-digest-retargeted",
                "mapping": { "spatialReferenceRole": "image", "referencedExportId": seg_exp_id },
                "objectCount": 1
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST,
        "SR reservation must reject companion SEG bound to a different destinationIdentity"
    );

    running.shutdown().await;
}
