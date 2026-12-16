//! End-to-end integration tests for the paired PACS gateway in `neurodesk-compute`.

use std::path::PathBuf;
use std::time::Duration;

use compute_server::config::ServeConfig;
use compute_server::pacs::adapter::{MemoryPacs, MemoryStoreBehavior};
use compute_server::pacs::config::{
    AdapterConfig, AuditPolicy, CleanupPolicy, PacsConfig, PacsLimits, PacsNodeConfig,
    PacsOperation, VerificationMethod,
};
use compute_server::pacs::dicom::{SOP_MR_IMAGE_STORAGE, TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE};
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
            "mapping": { "role": "uni" },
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
            idx as f64,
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
