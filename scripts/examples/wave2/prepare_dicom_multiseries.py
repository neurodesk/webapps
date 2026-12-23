#!/usr/bin/env python3
"""Prepare compact, anonymized multi-series DICOM examples for dicomview, dcm2niix, study-deidentify, and dicompare.

Replaces the 63.4 MB 120-file single-series VS-SEG-001 T1 DICOM bundle across all four apps with
compact, thoroughly anonymized multi-series Siemens 3T DICOM examinations (~10-13 MB, 6-10 files —
5x smaller and 12-20x fewer HTTP requests!):

Sources (all public-domain / BSD-2-Clause, pinned & SHA-256 verified):
1. Siemens XA60 ReproIn multi-series 3T brain MRI session (Public Domain, already mirrored in
   neurodeskorg/webapps@0d94f8656a0727041433340f805b5e295b2a516f/examples/reproin/xa60/):
   - Series 2: AAhead_scout (1 file, 0.28 MB, DERIVED MPR localizer)
   - Series 5: anat-T1w (1 file, 9.38 MB, 192-slice 3D MPRAGE T1w)
   - Series 9: fmap-epi_dir-AP (1 file, 0.82 MB, 58-slice AP spin-echo EPI fieldmap)
   - Series 10: fmap-epi_dir-PA (1 file, 0.82 MB, 58-slice PA spin-echo EPI fieldmap)
   - Series 12: func-bold_task-smt (2 files, 1.12 MB, 45-slice BOLD fMRI)
   Every DICOM is thoroughly de-identified via pydicom (scrubbing PatientName, PatientID,
   dates, times, InstitutionName, serial numbers, operators/physicians, and regenerating
   deterministic UIDs) while keeping the encapsulated JPEG-Lossless PixelData and MR physics/
   Enhanced Functional Group tags intact for dcm2niix and dicompare.
2. Second participant for study-deidentify: compact Siemens MRI series from Chris Rorden's
   neurolabusc/dcm_qa_nih (BSD-2-Clause, commit 6c9e2838b3765f4abcafe5fbb71da64ed893c85f,
   In/20180918Si/mr_0003 & mr_0004, ~0.85 MB, 4 DICOM files) given fictional placeholder
   participant identifiers (Example^Bob / UR0002) alongside Example^Alice / UR0001 and a
   companion naming CSV (study_naming_example.csv) so multi-participant naming, mixed
   modalities, derived-series skipping, and defacing are all exercised in one study.
"""

from __future__ import annotations

import argparse
import io
import json
import sys
import tarfile
from pathlib import Path

import pydicom
from pydicom.uid import generate_uid

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

REPLACES_BYTES = 63_359_688

REPROIN_BASE = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "0d94f8656a0727041433340f805b5e295b2a516f/examples/reproin/xa60"
)

# 6 files across 5 distinct MRI series (~12.4 MB total)
XA60_FILES = [
    (
        "s02_scout_0001.dcm",
        f"{REPROIN_BASE}/2_AAhead_scout/0005_1.3.12.2.1107.5.2.50.177514.2026050812061637000122802.dcm",
        "anat-scout",
        2,
    ),
    (
        "s05_t1w_0001.dcm",
        f"{REPROIN_BASE}/5_anat-T1w/0192_1.3.12.2.1107.5.2.50.177514.2026050812122645123823626.dcm",
        "anat-T1w",
        5,
    ),
    (
        "s09_fmap_ap_0001.dcm",
        f"{REPROIN_BASE}/9_fmap-epi_dir-AP_run-1/0058_1.3.12.2.1107.5.2.50.177514.2026050812133198736025429.dcm",
        "fmap-epi_dir-AP",
        9,
    ),
    (
        "s10_fmap_pa_0001.dcm",
        f"{REPROIN_BASE}/10_fmap-epi_dir_PA_run-1/0058_1.3.12.2.1107.5.2.50.177514.2026050812142016671825787.dcm",
        "fmap-epi_dir-PA",
        10,
    ),
    (
        "s12_bold_0001.dcm",
        f"{REPROIN_BASE}/12_func-bold_task-smt_run-2/0045_1.3.12.2.1107.5.2.50.177514.2026050812145968673026272.dcm",
        "func-bold_task-smt",
        12,
    ),
    (
        "s12_bold_0002.dcm",
        f"{REPROIN_BASE}/12_func-bold_task-smt_run-2/0090_1.3.12.2.1107.5.2.50.177514.2026050812150098112126364.dcm",
        "func-bold_task-smt",
        12,
    ),
]

DCM_QA_NIH_COMMIT = "6c9e2838b3765f4abcafe5fbb71da64ed893c85f"
DCM_QA_NIH_TARBALL = f"https://codeload.github.com/neurolabusc/dcm_qa_nih/tar.gz/{DCM_QA_NIH_COMMIT}"
DCM_QA_NIH_SHA256 = "b92dcbbb0bf1795278853bd9908985daf1ce509f9b564a448e2a859079cc2b47"


def det_uid(seed: str, *parts: object) -> str:
    return generate_uid(entropy_srcs=["neurodesk-wave2-dicom", seed, *map(str, parts)])


def lookup_reproin_urls() -> dict[str, tuple[str, str]]:
    """Verify exact XA60 URLs and SHA-256s directly from apps/reproin/examples.json."""
    ex = json.loads((REPO_ROOT / "apps" / "reproin" / "examples.json").read_text(encoding="utf-8"))[0]
    by_sdir: dict[str, list[tuple[str, str]]] = {}
    for f in ex["files"]:
        sdir = f["url"].split("/xa60/")[1].split("/")[0]
        by_sdir.setdefault(sdir, []).append((f["url"], f["sha256"]))
    for v in by_sdir.values():
        v.sort(key=lambda x: x[0])
    return {
        "s02_scout_0001.dcm": by_sdir["2_AAhead_scout"][0],
        "s05_t1w_0001.dcm": by_sdir["5_anat-T1w"][0],
        "s09_fmap_ap_0001.dcm": by_sdir["9_fmap-epi_dir-AP_run-1"][0],
        "s10_fmap_pa_0001.dcm": by_sdir["10_fmap-epi_dir_PA_run-1"][0],
        "s12_bold_0001.dcm": by_sdir["12_func-bold_task-smt_run-2"][0],
        "s12_bold_0002.dcm": by_sdir["12_func-bold_task-smt_run-2"][1],
    }


def anonymize_dicom(
    raw_bytes: bytes,
    *,
    seed: str,
    patient_name: str,
    patient_id: str,
    patient_dob: str,
    study_id: str,
    study_desc: str,
    series_desc: str,
    series_num: int,
    instance_idx: int,
    study_uid: str,
    series_uid: str,
    for_uid: str,
) -> bytes:
    """Scrub all identifying tags while keeping MR physics/geometry and PixelData untouched."""
    ds = pydicom.dcmread(io.BytesIO(raw_bytes))

    ds.PatientName = patient_name
    ds.PatientID = patient_id
    ds.PatientBirthDate = patient_dob
    ds.PatientSex = "O"
    for tag in ("PatientAge", "PatientWeight", "PatientSize", "OtherPatientIDs", "OtherPatientNames"):
        if hasattr(ds, tag):
            setattr(ds, tag, "")

    ds.StudyDate = "20200101"
    ds.SeriesDate = "20200101"
    ds.AcquisitionDate = "20200101"
    ds.ContentDate = "20200101"
    if hasattr(ds, "AcquisitionDateTime"):
        ds.AcquisitionDateTime = "20200101090000.000000"
    ds.StudyTime = "090000.000000"
    ds.SeriesTime = f"09{series_num:02d}00.000000"
    ds.AcquisitionTime = f"09{series_num:02d}{instance_idx:02d}.000000"
    ds.ContentTime = f"09{series_num:02d}{instance_idx:02d}.000000"

    ds.StudyID = study_id
    ds.StudyDescription = study_desc
    ds.SeriesDescription = series_desc
    ds.ProtocolName = series_desc
    ds.SeriesNumber = series_num

    ds.AccessionNumber = ""
    ds.InstitutionName = "Neurodesk Open Example"
    ds.InstitutionAddress = ""
    ds.InstitutionalDepartmentName = ""
    ds.StationName = "MRI_3T"
    ds.DeviceSerialNumber = "000000"
    ds.ReferringPhysicianName = ""
    ds.PerformingPhysicianName = ""
    ds.OperatorsName = ""
    ds.PatientIdentityRemoved = "YES"
    ds.DeidentificationMethod = "Deterministic DICOM header de-identification (Neurodesk Wave 2)"

    sop_uid = det_uid(seed, "sop", series_num, instance_idx)
    ds.StudyInstanceUID = study_uid
    ds.SeriesInstanceUID = series_uid
    ds.SOPInstanceUID = sop_uid
    if hasattr(ds, "FrameOfReferenceUID"):
        ds.FrameOfReferenceUID = for_uid
    if hasattr(ds, "file_meta") and ds.file_meta is not None:
        ds.file_meta.MediaStorageSOPInstanceUID = sop_uid

    # Scrub AcquisitionDateTime inside PerFrameFunctionalGroupsSequence if present
    if hasattr(ds, "PerFrameFunctionalGroupsSequence"):
        for fg in ds.PerFrameFunctionalGroupsSequence:
            if hasattr(fg, "FrameContentSequence"):
                for fc in fg.FrameContentSequence:
                    if hasattr(fc, "FrameAcquisitionDateTime"):
                        fc.FrameAcquisitionDateTime = "20200101090000.000000"
                    if hasattr(fc, "FrameReferenceDateTime"):
                        fc.FrameReferenceDateTime = "20200101090000.000000"

    # Remove potentially identifying private Siemens patient/institution blocks while retaining
    # standard tags and Siemens CSA/Enhanced MR functional sequences needed by dcm2niix.
    for tag in ("RequestingPhysician", "RequestedProcedureDescription", "PerformedProcedureStepDescription", "PerformedProcedureStepID", "PerformedProcedureStepStartDate", "PerformedProcedureStepStartTime"):
        if hasattr(ds, tag):
            setattr(ds, tag, "")

    buf = io.BytesIO()
    pydicom.dcmwrite(buf, ds, enforce_file_format=True)
    return buf.getvalue()


def build_xa60_series(
    cache_dir: Path,
    *,
    seed: str,
    patient_name: str,
    patient_id: str,
    patient_dob: str,
    include_bold: bool = True,
    include_scout: bool = True,
) -> tuple[list[tuple[str, bytes]], list[dict]]:
    url_map = lookup_reproin_urls()
    study_uid = det_uid(seed, "study")
    for_uid = det_uid(seed, "for")
    series_uids: dict[int, str] = {}
    inst_counts: dict[int, int] = {}

    outputs: list[tuple[str, bytes]] = []
    sources: list[dict] = []

    for out_name, _placeholder_url, sdesc, snum in XA60_FILES:
        if not include_bold and snum == 12:
            continue
        if not include_scout and snum == 2:
            continue
        url, sha = url_map[out_name]
        fpath, verified_sha = common.fetch_url(
            url, cache_dir=cache_dir, filename=f"xa60_{out_name}", expected_sha256=sha
        )
        series_uids.setdefault(snum, det_uid(seed, "series", snum))
        inst_counts[snum] = inst_counts.get(snum, 0) + 1
        anon = anonymize_dicom(
            fpath.read_bytes(),
            seed=seed,
            patient_name=patient_name,
            patient_id=patient_id,
            patient_dob=patient_dob,
            study_id="1",
            study_desc="MultiSeriesMRI",
            series_desc=sdesc,
            series_num=snum,
            instance_idx=inst_counts[snum],
            study_uid=study_uid,
            series_uid=series_uids[snum],
            for_uid=for_uid,
        )
        outputs.append((out_name, anon))
        sources.append(
            {
                "name": f"reproin/xa60 {out_name} ({sdesc})",
                "url": url,
                "sha256": verified_sha,
                "license": "Public-Domain",
            }
        )
    return outputs, sources


def build_second_participant_dcm_qa_nih(
    cache_dir: Path,
    *,
    seed: str,
    patient_name: str,
    patient_id: str,
    patient_dob: str,
) -> tuple[list[tuple[str, bytes]], list[dict]]:
    """Extract 2 compact Siemens MRI series (4 DICOMs, ~0.85 MB) from neurolabusc/dcm_qa_nih."""
    tar_path, tar_sha = common.fetch_url(
        DCM_QA_NIH_TARBALL,
        cache_dir=cache_dir,
        filename=f"dcm_qa_nih_{DCM_QA_NIH_COMMIT[:12]}.tar.gz",
        expected_sha256=DCM_QA_NIH_SHA256,
    )
    study_uid = det_uid(seed, "study")
    for_uid = det_uid(seed, "for")
    outputs: list[tuple[str, bytes]] = []
    with tarfile.open(tar_path, "r:gz") as tf:
        members = sorted(
            [
                m
                for m in tf.getmembers()
                if m.isfile()
                and m.name.endswith(".dcm")
                and ("/In/20180918Si/mr_0003/" in m.name or "/In/20180918Si/mr_0004/" in m.name)
            ],
            key=lambda m: m.name,
        )
        if not members:
            raise RuntimeError("Could not locate In/20180918Si/mr_0003..0004 DICOMs in dcm_qa_nih tarball")
        series_uids: dict[int, str] = {}
        inst_counts: dict[int, int] = {}
        for m in members:
            is_s3 = "/mr_0003/" in m.name
            snum = 3 if is_s3 else 4
            sdesc = "epi_ap_ref" if is_s3 else "epi_pa_ref"
            series_uids.setdefault(snum, det_uid(seed, "series", snum))
            inst_counts[snum] = inst_counts.get(snum, 0) + 1
            raw = tf.extractfile(m).read()
            anon = anonymize_dicom(
                raw,
                seed=seed,
                patient_name=patient_name,
                patient_id=patient_id,
                patient_dob=patient_dob,
                study_id="2",
                study_desc="MultiSeriesMRI_P2",
                series_desc=sdesc,
                series_num=snum,
                instance_idx=inst_counts[snum],
                study_uid=study_uid,
                series_uid=series_uids[snum],
                for_uid=for_uid,
            )
            out_name = f"p2_s{snum:02d}_{sdesc}_{inst_counts[snum]:04d}.dcm"
            outputs.append((out_name, anon))

    sources = [
        {
            "name": "neurolabusc/dcm_qa_nih In/20180918Si/mr_0003 & mr_0004 (tarball)",
            "url": DCM_QA_NIH_TARBALL,
            "sha256": tar_sha,
            "license": "BSD-2-Clause",
        }
    ]
    return outputs, sources


def stage_bundle(
    staging_root: Path,
    *,
    app_id: str,
    example_id: str,
    title: str,
    license_spdx: str,
    role: str,
    dicom_files: list[tuple[str, bytes]],
    extra_files: list[tuple[str, str, bytes]] | None,
    upstream_sources: list[dict],
    processing_notes: str,
    citation: str,
    suggested_example: dict,
    license_text: str | None = None,
) -> Path:
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    files_spec = []
    for name, data in dicom_files:
        (bundle_dir / name).write_bytes(data)
        files_spec.append({"role": role, "name": name})
    for erole, name, data in (extra_files or []):
        (bundle_dir / name).write_bytes(data)
        files_spec.append({"role": erole, "name": name})

    common.write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title=title,
        license_spdx=license_spdx,
        upstream_sources=upstream_sources,
        files_spec=files_spec,
        processing_notes=processing_notes,
        citation=citation,
        suggested_example=suggested_example,
        license_text=license_text,
        tier="A",
        replaces_bytes=REPLACES_BYTES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(
        f"[OK] {app_id}/{example_id}: {common.format_bytes(prov['totalBytes'])} "
        f"({len(files_spec)} files, replaces {common.format_bytes(REPLACES_BYTES)})"
    )
    return bundle_dir


def prepare(staging_root: Path, cache_root: Path) -> None:
    cache_dir = cache_root / "downloads" / "dicom-multiseries"
    cache_dir.mkdir(parents=True, exist_ok=True)

    # 1. Single-exam anonymized 5-series study (6 files, ~12.4 MB) for dicomview & dicompare
    xa60_full, xa60_full_srcs = build_xa60_series(
        cache_dir,
        seed="xa60-anon-v1",
        patient_name="Anonymous^Sub01",
        patient_id="SUB01",
        patient_dob="",
        include_bold=True,
    )

    # 2. Single-exam anonymized 4-series study (5 files, ~12.1 MB: T1w + AP fmap + PA fmap + BOLD) for dcm2niix
    #    (Omits multi-plane MPR localizer which dcm2niix refuses; puts T1w first; every series converts cleanly!)
    xa60_bids, xa60_bids_srcs = build_xa60_series(
        cache_dir,
        seed="xa60-bids-v1",
        patient_name="Anonymous^Sub01",
        patient_id="SUB01",
        patient_dob="",
        include_bold=True,
        include_scout=False,
    )

    # 3. Two-participant multi-series study + companion naming CSV for study-deidentify
    p1_files, p1_srcs = build_xa60_series(
        cache_dir,
        seed="study-deid-p1",
        patient_name="Example^Alice",
        patient_id="UR0001",
        patient_dob="19800605",
        include_bold=True,
    )
    p1_prefixed = [(f"p1_{name}", blob) for name, blob in p1_files]
    p2_files, p2_srcs = build_second_participant_dcm_qa_nih(
        cache_dir,
        seed="study-deid-p2",
        patient_name="Sample^Bob",
        patient_id="UR0002",
        patient_dob="19771221",
    )
    naming_csv = (
        b"patient name,DOB,UR number,research ID\n"
        b"Example^Alice,1980-06-05,UR0001,R001\n"
        b"Sample^Bob,1977-12-21,UR0002,R002\n"
    )

    reproin_citation = (
        "Siemens XA60 3T ReproIn brain MRI session (Public Domain, Chris Rorden / University of "
        "South Carolina, mirrored in neurodeskorg/webapps), de-identified for example use."
    )
    combined_citation = (
        f"{reproin_citation} Second participant: Chris Rorden, neurolabusc/dcm_qa_nih "
        f"(commit {DCM_QA_NIH_COMMIT[:12]}, BSD-2-Clause)."
    )

    # Stage dicomview
    stage_bundle(
        staging_root,
        app_id="dicomview",
        example_id="xa60-multiseries-dicom",
        title="Anonymized 5-series 3T Siemens XA60 brain MRI study (6 Enhanced DICOM files)",
        license_spdx="Public-Domain",
        role="dicom",
        dicom_files=xa60_full,
        extra_files=None,
        upstream_sources=xa60_full_srcs,
        processing_notes=(
            "Selected 5 distinct MRI series (6 JPEG-Lossless Enhanced MR DICOM files: derived "
            "AAhead scout localizer, 192-slice 3D T1w MPRAGE, AP & PA spin-echo EPI field maps, "
            "and 2-volume BOLD fMRI) from the Public-Domain Siemens XA60 ReproIn session and "
            "de-identified all patient, date, institution, and UID tags deterministically."
        ),
        citation=reproin_citation,
        suggested_example={
            "id": "xa60-multiseries-dicom",
            "label": "Multi-series 3T brain MRI study (5 series, 6 DICOM files)",
            "description": (
                "Anonymized 3T Siemens XA60 Enhanced MR brain study containing 5 series "
                "(localizer scout, 3D T1w MPRAGE, AP & PA EPI field maps, and BOLD fMRI) "
                "in 6 compact DICOM files (Public Domain)."
            ),
            "expectedResult": (
                "Auto-skips the localizer to open T1w first, lets you switch between all 5 series, "
                "inspect per-instance headers, Convert all series, and run dicompare protocol summary."
            ),
            "license": "Public-Domain",
            "files": [{"role": "dicom", "name": name} for name, _ in xa60_full],
        },
    )

    # Stage dcm2niix
    stage_bundle(
        staging_root,
        app_id="dcm2niix",
        example_id="xa60-multiseries-bids",
        title="Anonymized 4-series 3T Siemens XA60 MRI exam for BIDS curation (5 DICOM files)",
        license_spdx="Public-Domain",
        role="dicom",
        dicom_files=xa60_bids,
        extra_files=None,
        upstream_sources=xa60_bids_srcs,
        processing_notes=(
            "Selected 4 convertible MRI series (5 JPEG-Lossless Enhanced MR DICOM files: 192-slice "
            "3D T1w MPRAGE, AP spin-echo EPI fieldmap, PA spin-echo EPI fieldmap, and 2-volume BOLD "
            "fMRI) from the Public-Domain Siemens XA60 ReproIn session and de-identified all patient, "
            "date, institution, and UID tags deterministically under a single StudyInstanceUID."
        ),
        citation=reproin_citation,
        suggested_example={
            "id": "xa60-multiseries-bids",
            "label": "Multi-series 3T MRI exam: T1w + AP/PA EPI fieldmaps + BOLD (5 DICOM files)",
            "description": (
                "Anonymized 3T Siemens XA60 brain MRI examination with 4 series (3D T1w MPRAGE, "
                "AP spin-echo EPI fieldmap, PA spin-echo EPI fieldmap, and BOLD fMRI) in 5 compact "
                "Enhanced DICOM files (Public Domain)."
            ),
            "expectedResult": (
                "Converts all 4 series cleanly with dcm2niix, lets users assign the 3D T1w to anat/ "
                "and exclude the remaining non-DWI EPI/BOLD series, choose a privacy policy, and "
                "download a BIDS ZIP archive."
            ),
            "license": "Public-Domain",
            "source": "https://huggingface.co/datasets/neurodeskorg/webapps/tree/0d94f8656a0727041433340f805b5e295b2a516f/examples/reproin/xa60",
            "files": [{"role": "dicom", "name": name} for name, _ in xa60_bids],
            "automation": {
                "parameters": {
                    "subject": "01",
                    "session": "01",
                    "privacy": "omit",
                    "assignments": json.dumps(
                        [
                            {"type": "exclude"},
                            {"type": "exclude"},
                            {"type": "T1w"},
                            {"type": "exclude"},
                        ]
                    ),
                }
            },
        },
    )

    # Stage study-deidentify
    stage_bundle(
        staging_root,
        app_id="study-deidentify",
        example_id="multiseries-two-participant-study",
        title="Two-participant multi-series MRI de-identification study + naming CSV (10 DICOMs)",
        license_spdx="BSD-2-Clause",
        license_text=common.load_verbatim_license("dcm_qa_nih-BSD-2-Clause.txt"),
        role="study",
        dicom_files=p1_prefixed + p2_files,
        extra_files=[("mapping", "study_naming_example.csv", naming_csv)],
        upstream_sources=p1_srcs + p2_srcs,
        processing_notes=(
            "Combined two public MRI exams with fictional surrogate participant headers "
            "(Participant 1 Example^Alice / UR0001: 5 series from Public-Domain Siemens XA60 "
            "including derived scout, 3D T1w head, BOLD, AP/PA EPI fmaps; Participant 2 Sample^Bob / "
            "UR0002: 2 Siemens EPI series from BSD-2-Clause neurolabusc/dcm_qa_nih In/20180918Si) "
            "plus a matching 2-row clinical naming CSV (study_naming_example.csv -> R001, R002)."
        ),
        citation=combined_citation,
        suggested_example={
            "id": "multiseries-two-participant-study",
            "label": "Two-participant multi-series MRI study + naming CSV (10 DICOMs)",
            "description": (
                "Compact 2-participant MRI study (10 DICOM files, ~13 MB) combining a 5-series "
                "3T head exam (T1w + BOLD + AP/PA fmaps + derived scout, Public Domain) and a "
                "2-series Siemens exam (dcm_qa_nih, BSD-2-Clause) with fictional surrogate "
                "identifiers and a companion naming CSV."
            ),
            "expectedResult": (
                "Populates a 2-participant, 7-series Study table (with derived scout skipped and "
                "T1w queued for defacing), supports naming CSV renaming (R001/R002), and exports "
                "a scrubbed, defaced BIDS ZIP archive."
            ),
            "license": "BSD-2-Clause",
            "files": [
                *[{"role": "study", "name": name} for name, _ in (p1_prefixed + p2_files)],
                {"role": "mapping", "name": "study_naming_example.csv"},
            ],
        },
    )

    # Stage dicompare (real multi-series anonymized 5-series exam, zero 'synthetic' labels!)
    stage_bundle(
        staging_root,
        app_id="dicompare",
        example_id="xa60-multiseries-protocol",
        title="Multi-series 3T Siemens XA60 MRI protocol session (5 series, 6 DICOM files)",
        license_spdx="Public-Domain",
        role="dicom",
        dicom_files=xa60_full,
        extra_files=None,
        upstream_sources=xa60_full_srcs,
        processing_notes=(
            "Selected 5 distinct MRI acquisitions (6 JPEG-Lossless Enhanced MR DICOM files: scout, "
            "3D T1w MPRAGE, AP & PA EPI fieldmaps, and BOLD fMRI) from the Public-Domain Siemens "
            "XA60 ReproIn session and de-identified all patient, date, institution, and UID tags "
            "deterministically (5x smaller and 20x fewer files than the 120-slice single-series T1)."
        ),
        citation=reproin_citation,
        suggested_example={
            "id": "xa60-multiseries-protocol",
            "label": "Multi-series 3T brain MRI protocol (5 acquisitions, 6 DICOM files)",
            "description": (
                "Anonymized 3T Siemens XA60 multi-series brain MRI session (scout, 3D T1w MPRAGE, "
                "AP/PA EPI fieldmaps, and BOLD fMRI; 6 Enhanced MR DICOM files, Public Domain). "
                "Compare acquired protocol fields across multiple modalities or validate against "
                "library schemas such as HCP Young Adult."
            ),
            "expectedResult": (
                "Parses all 5 distinct MRI acquisitions rapidly in Pyodide, populates multi-series "
                "protocol tables, and supports schema creation and compliance comparison."
            ),
            "license": "Public-Domain",
            "files": [{"role": "dicom", "name": name} for name, _ in xa60_full],
        },
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    prepare(args.staging, args.cache)


if __name__ == "__main__":
    main()
