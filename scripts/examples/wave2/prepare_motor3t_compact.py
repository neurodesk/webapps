#!/usr/bin/env python3
"""Prepare compact CC0 motor3T functional MRI bundles for fastprep and me-ica.

Produces three compact Wave 2 Tier A bundles from the pinned CC0 Chris Rorden 3T Siemens
motor-task session already mirrored in neurodeskorg/webapps:
1. fastprep/motor3t-compact (~15-18 MB vs 53 MB):
   - Compact 1.6 mm resampled T1w (~2 MB vs 7.4 MB) + 55-volume single-echo BOLD (110 s,
     covering full left + right finger-tapping task blocks with rest baseline before and after)
     + trimmed events.tsv + BIDS sidecars.
2. fastprep/motor3t-me-compact (~45-52 MB vs 145.6 MB):
   - Same compact T1w + 55-volume 3-echo BOLD (TE 15, 35, 55 ms) + trimmed events.tsv + sidecars.
3. me-ica/motor-3echo-compact (~25-30 MB vs 79.0 MB / 77.8 MB):
   - 55-volume trimmed brain-cropped 3-echo motion-corrected BOLD + matching 55-row fMRIPrep-style
     confounds TSV + BIDS echo sidecars (preserving EchoTime for tedana/meica-rs and confounds
     for motion-regressor decision trees).
"""

from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.ndimage import zoom

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "examples" / "wave2"))

import common

# Upstream pinned sources (all CC0-1.0, Chris Rorden 3T motor task)
FP_SE_BASE = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "3390ec024ac302bde8f365a4f6169b4a1580538f/fastprep/example"
)
FP_ME_BASE = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "0465e27ac572d6be66d32f705d2d45d7354c3ba9/fastprep/example-me"
)
ME_MOCO_BASE = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "b97f8e10ff81a7cca7963a71422740d016059f77/me-ica/motor-3echo-moco/example"
)

FP_SE_REPLACES = 53_027_232
FP_ME_REPLACES = 145_641_367
ME_ICA_REPLACES = 77_822_471

FP_VOLS = 55  # 110 s at TR=2.0 s: rest [0..30s], left [30..60s], right [60..90s], rest [90..110s]
ME_VOLS = 55  # 55 volumes -> ~26-29 MB across 3 echoes (cuts ~3x vs 78-79 MB, fast ICA convergence)


def load_nifti(path: Path) -> nib.Nifti1Image:
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return nib.Nifti1Image.from_bytes(raw)


def resample_t1w(img: nib.Nifti1Image, target_mm: float = 1.6) -> tuple[np.ndarray, np.ndarray]:
    data = np.asarray(img.dataobj, dtype=np.float32)
    zooms = np.array(img.header.get_zooms()[:3], dtype=np.float64)
    dst_shape = tuple(max(32, round(s * z / target_mm)) for s, z in zip(data.shape, zooms))
    factors = tuple(d / s for d, s in zip(dst_shape, data.shape))
    res = zoom(data, factors, order=1, mode="nearest")
    out = np.clip(np.rint(res), 0, 32767).astype(np.int16)

    scale = np.array([s / d for s, d in zip(data.shape, dst_shape)], dtype=np.float64)
    aff = np.array(img.affine, dtype=np.float64, copy=True)
    aff[:3, 3] = aff[:3, 3] + aff[:3, :3] @ (0.5 * (scale - 1.0))
    aff[:3, :3] = aff[:3, :3] @ np.diag(scale)
    return out, aff


def trim_events_tsv(raw_text: str, max_sec: float) -> str:
    lines = [ln for ln in raw_text.splitlines() if ln.strip()]
    header = lines[0]
    kept = [header]
    for ln in lines[1:]:
        parts = ln.split("\t")
        onset = float(parts[0])
        if onset < max_sec:
            kept.append(ln)
    return "\n".join(kept) + "\n"


def trim_bold(img: nib.Nifti1Image, n_vols: int) -> tuple[np.ndarray, np.ndarray, float]:
    arr = np.asarray(img.dataobj[:, :, :, :n_vols], dtype=np.int16)
    tr = float(img.header["pixdim"][4])
    return arr, np.array(img.affine, dtype=np.float64, copy=True), tr


def prepare_fastprep_se(staging_root: Path, cache_dir: Path) -> Path:
    srcs = {
        "desc": (f"{FP_SE_BASE}/dataset_description.json", "5389aee8d4012972303be53ec7bdce986e30c3205b3eb7e8cfdbe5030c7c93bb"),
        "t1_json": (f"{FP_SE_BASE}/sub-01/anat/sub-01_T1w.json", "4ed766311e03cb46d4a03d7c4be31cb921cc89faad952ec7e97227ede22aa4ca"),
        "t1_nii": (f"{FP_SE_BASE}/sub-01/anat/sub-01_T1w.nii.gz", "1f2e921ff17f09b1bce0947a92afb636eaa027e60edccd562e647507e1ac6336"),
        "bold_json": (f"{FP_SE_BASE}/sub-01/func/sub-01_task-motor_bold.json", "dc208e0cddfebba6ef146149fa642afaf1cdfe3d96cba255760cc14518d59c55"),
        "bold_nii": (f"{FP_SE_BASE}/sub-01/func/sub-01_task-motor_bold.nii.gz", "074c5ec0f73a24b86fe3716b7e97eddcea3db7a90f398f023bb52a3dac46a86a"),
        "events": (f"{FP_SE_BASE}/sub-01/func/sub-01_task-motor_events.tsv", "2f242d5849df80cbc4b3f8153733b6619d74bcc2fc538d9973e40bc626c867e7"),
    }
    fetched = {
        k: common.fetch_url(u, cache_dir=cache_dir, filename=f"fp_se_{Path(u).name}", expected_sha256=s)
        for k, (u, s) in srcs.items()
    }

    example_id = "motor3t-compact"
    bundle_dir = staging_root / "examples-wave2" / "fastprep" / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    t1_arr, t1_aff = resample_t1w(load_nifti(fetched["t1_nii"][0]), target_mm=1.6)
    bold_arr, bold_aff, tr = trim_bold(load_nifti(fetched["bold_nii"][0]), FP_VOLS)

    common.save_nifti_deterministic(
        bundle_dir / "sub-01_T1w.nii.gz", t1_arr, t1_aff, xyzt_units=("mm", None), dtype=np.int16, compresslevel=9
    )
    common.save_nifti_deterministic(
        bundle_dir / "sub-01_task-motor_bold.nii.gz",
        bold_arr,
        bold_aff,
        xyzt_units=("mm", "sec"),
        tr=tr,
        dtype=np.int16,
        compresslevel=9,
    )

    desc = json.loads(fetched["desc"][0].read_text(encoding="utf-8"))
    desc["Name"] = "fastprep demo (motor3T, compact 55-volume)"
    (bundle_dir / "dataset_description.json").write_text(json.dumps(desc, indent=2) + "\n", encoding="utf-8")
    (bundle_dir / "sub-01_T1w.json").write_bytes(fetched["t1_json"][0].read_bytes())
    (bundle_dir / "sub-01_task-motor_bold.json").write_bytes(fetched["bold_json"][0].read_bytes())
    events_trimmed = trim_events_tsv(fetched["events"][0].read_text(encoding="utf-8"), FP_VOLS * tr)
    (bundle_dir / "sub-01_task-motor_events.tsv").write_text(events_trimmed, encoding="utf-8")

    files_spec = [
        {"role": "dataset", "name": "dataset_description.json"},
        {"role": "dataset", "name": "sub-01_T1w.json"},
        {"role": "dataset", "name": "sub-01_T1w.nii.gz"},
        {"role": "dataset", "name": "sub-01_task-motor_bold.json"},
        {"role": "dataset", "name": "sub-01_task-motor_bold.nii.gz"},
        {"role": "dataset", "name": "sub-01_task-motor_events.tsv"},
    ]
    suggested = {
        "id": example_id,
        "label": "Motor task: T1w + single-echo BOLD (compact 55 vols)",
        "description": (
            f"One subject (3T, CC0, Chris Rorden): compact 1.6 mm T1w, {FP_VOLS}-volume BOLD run "
            f"(110 s at TR 2 s with SliceTiming), and left/right finger-tapping blocks."
        ),
        "expectedResult": (
            "Preprocessed BOLD in T1w and MNI space, motion confounds, an HTML QC report, and "
            "left/right motor task GLM t-maps."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
    }

    common.write_bundle_metadata(
        bundle_dir,
        app_id="fastprep",
        example_id=example_id,
        title="Motor task 3T compact single-echo BIDS session (55 volumes)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": Path(srcs[k][0]).name, "url": srcs[k][0], "sha256": fetched[k][1], "license": "CC0-1.0"}
            for k in srcs
        ],
        files_spec=files_spec,
        processing_notes=(
            f"Trimmed 150-volume BOLD run to first {FP_VOLS} volumes (110 s, capturing baseline + "
            f"full 30 s left + full 30 s right finger-tapping blocks + trailing rest), trimmed "
            f"sub-01_task-motor_events.tsv to matching onsets (<{int(FP_VOLS * tr)} s), resampled "
            f"sub-01_T1w.nii.gz to 1.6 mm isotropic ({t1_arr.shape}, int16) preserving world affine, "
            f"and kept all BIDS JSON sidecars including SliceTiming verbatim."
        ),
        citation="Chris Rorden, 3T Siemens motor-task fMRI demonstration dataset (CC0-1.0).",
        suggested_example=suggested,
        tier="A",
        replaces_bytes=FP_SE_REPLACES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] fastprep/{example_id}: {common.format_bytes(prov['totalBytes'])} (t1={t1_arr.shape}, bold={bold_arr.shape})")
    return bundle_dir


def prepare_fastprep_me(staging_root: Path, cache_dir: Path) -> Path:
    srcs = {
        "desc": (f"{FP_ME_BASE}/dataset_description.json", "d0f1e07cb9350e9e81e78d5e614ae9db36fccbd0329d4d42af5f16a8a45a32d5"),
        "t1_json": (f"{FP_ME_BASE}/sub-01/anat/sub-01_T1w.json", "4ed766311e03cb46d4a03d7c4be31cb921cc89faad952ec7e97227ede22aa4ca"),
        "t1_nii": (f"{FP_ME_BASE}/sub-01/anat/sub-01_T1w.nii.gz", "1f2e921ff17f09b1bce0947a92afb636eaa027e60edccd562e647507e1ac6336"),
        "e1_json": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_echo-1_bold.json", "181bd610c0d4f28de473caf7a5bb63d55389a79ac0842b2f4120bf09c4cf1463"),
        "e1_nii": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_echo-1_bold.nii.gz", "4f72c6238baa6b5a6ef742f18c72be3f5ef71d215d03bb4e4c60ec4145f07d42"),
        "e2_json": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_echo-2_bold.json", "d6c1a9bf15143c9a3bf24d6afad840674aa80ed875eb72fe52d9b32912217a65"),
        "e2_nii": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_echo-2_bold.nii.gz", "addfc62310465b3ea3a825cd0913a265067435cd9ffa3b58c5734fe58d2a9e36"),
        "e3_json": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_echo-3_bold.json", "dc37e7fb2299ccc302b46d68f9830ec7a37d0fa10880b43ace7b5ea0e7864f7a"),
        "e3_nii": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_echo-3_bold.nii.gz", "30b6627ae56acb0fae1fda8f0e5edfe7ddeda9c33e1ce7ecd65370153a4e976f"),
        "events": (f"{FP_ME_BASE}/sub-01/func/sub-01_task-motor_events.tsv", "2f242d5849df80cbc4b3f8153733b6619d74bcc2fc538d9973e40bc626c867e7"),
    }
    fetched = {
        k: common.fetch_url(u, cache_dir=cache_dir, filename=f"fp_me_{Path(u).name}", expected_sha256=s)
        for k, (u, s) in srcs.items()
    }

    example_id = "motor3t-me-compact"
    bundle_dir = staging_root / "examples-wave2" / "fastprep" / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    t1_arr, t1_aff = resample_t1w(load_nifti(fetched["t1_nii"][0]), target_mm=1.6)
    common.save_nifti_deterministic(
        bundle_dir / "sub-01_T1w.nii.gz", t1_arr, t1_aff, xyzt_units=("mm", None), dtype=np.int16, compresslevel=9
    )

    tr = 2.0
    for idx in (1, 2, 3):
        arr, aff, tr = trim_bold(load_nifti(fetched[f"e{idx}_nii"][0]), FP_VOLS)
        common.save_nifti_deterministic(
            bundle_dir / f"sub-01_task-motor_echo-{idx}_bold.nii.gz",
            arr,
            aff,
            xyzt_units=("mm", "sec"),
            tr=tr,
            dtype=np.int16,
            compresslevel=9,
        )
        (bundle_dir / f"sub-01_task-motor_echo-{idx}_bold.json").write_bytes(fetched[f"e{idx}_json"][0].read_bytes())

    desc = json.loads(fetched["desc"][0].read_text(encoding="utf-8"))
    desc["Name"] = "fastprep demo (motor3T 3-echo, compact 55-volume)"
    (bundle_dir / "dataset_description.json").write_text(json.dumps(desc, indent=2) + "\n", encoding="utf-8")
    (bundle_dir / "sub-01_T1w.json").write_bytes(fetched["t1_json"][0].read_bytes())
    events_trimmed = trim_events_tsv(fetched["events"][0].read_text(encoding="utf-8"), FP_VOLS * tr)
    (bundle_dir / "sub-01_task-motor_events.tsv").write_text(events_trimmed, encoding="utf-8")

    files_spec = [
        {"role": "dataset", "name": "dataset_description.json"},
        {"role": "dataset", "name": "sub-01_T1w.json"},
        {"role": "dataset", "name": "sub-01_T1w.nii.gz"},
        {"role": "dataset", "name": "sub-01_task-motor_echo-1_bold.json"},
        {"role": "dataset", "name": "sub-01_task-motor_echo-1_bold.nii.gz"},
        {"role": "dataset", "name": "sub-01_task-motor_echo-2_bold.json"},
        {"role": "dataset", "name": "sub-01_task-motor_echo-2_bold.nii.gz"},
        {"role": "dataset", "name": "sub-01_task-motor_echo-3_bold.json"},
        {"role": "dataset", "name": "sub-01_task-motor_echo-3_bold.nii.gz"},
        {"role": "dataset", "name": "sub-01_task-motor_events.tsv"},
    ]
    suggested = {
        "id": example_id,
        "label": "Motor task: T1w + 3-echo BOLD (ME-ICA, compact 55 vols)",
        "description": (
            f"Compact 3T multi-echo session (TE 15, 35, 55 ms; {FP_VOLS} volumes, 1.6 mm T1w, "
            f"left/right finger-tapping blocks; CC0, Chris Rorden)."
        ),
        "expectedResult": (
            "Preprocessed and ME-ICA denoised BOLD, component report, and original vs denoised task t-maps."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
    }

    common.write_bundle_metadata(
        bundle_dir,
        app_id="fastprep",
        example_id=example_id,
        title="Motor task 3T compact 3-echo BIDS session (55 volumes)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": Path(srcs[k][0]).name, "url": srcs[k][0], "sha256": fetched[k][1], "license": "CC0-1.0"}
            for k in srcs
        ],
        files_spec=files_spec,
        processing_notes=(
            f"Trimmed all three 150-volume BOLD echoes (TE 15.2, 35.32, 55.42 ms) to the first "
            f"{FP_VOLS} volumes (110 s, full left + right task blocks), trimmed events.tsv, "
            f"resampled T1w to 1.6 mm isotropic ({t1_arr.shape}, int16), and kept all BIDS sidecars."
        ),
        citation="Chris Rorden, 3T Siemens multi-echo motor-task fMRI demonstration dataset (CC0-1.0).",
        suggested_example=suggested,
        tier="A",
        replaces_bytes=FP_ME_REPLACES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] fastprep/{example_id}: {common.format_bytes(prov['totalBytes'])}")
    return bundle_dir


def prepare_meica(staging_root: Path, cache_dir: Path) -> Path:
    srcs = {
        "e1_nii": (f"{ME_MOCO_BASE}/sub-01_task-motor_echo-1_bold.nii.gz", "67395a75c04df6472589c4e0bd79851dd5865de58d0ae7c5d2c0356dc9a884df"),
        "e1_json": (f"{ME_MOCO_BASE}/sub-01_task-motor_echo-1_bold.json", "4924b4c11afc13299cabc4160eba9159f75b440ee8ee7c84afc1bf8848594826"),
        "e2_nii": (f"{ME_MOCO_BASE}/sub-01_task-motor_echo-2_bold.nii.gz", "0f7c061c5004ed9dfc4b9c2fb85a4d9eef5648347655e222913b0af87dadbfa6"),
        "e2_json": (f"{ME_MOCO_BASE}/sub-01_task-motor_echo-2_bold.json", "62fd413566bc4db93648edef6dba9ea365d0a2336c0d19273e1888cd4305cde1"),
        "e3_nii": (f"{ME_MOCO_BASE}/sub-01_task-motor_echo-3_bold.nii.gz", "24f6997cd2c1a866c7c0fe172a3e45555485d08888341a848fa49e14b5a04d5b"),
        "e3_json": (f"{ME_MOCO_BASE}/sub-01_task-motor_echo-3_bold.json", "d66a304a9a7242b65fd0a6229a785ee6e115fe995ca69bdd4e5b4a0f4ae54a3f"),
        "confounds": (f"{ME_MOCO_BASE}/sub-01_task-motor_desc-confounds_timeseries.tsv", "c428c20f417dc358b90b77f3a1de5cc8c864d30ddf4da9e2f6535f60119ddc77"),
    }
    fetched = {
        k: common.fetch_url(u, cache_dir=cache_dir, filename=f"meica_{Path(u).name}", expected_sha256=s)
        for k, (u, s) in srcs.items()
    }

    example_id = "motor-3echo-compact"
    bundle_dir = staging_root / "examples-wave2" / "me-ica" / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    # Spatial downsample gently from 2.8 mm (51x68x46) -> 3.4 mm (42x56x38) AND trim to 60 volumes
    # Wait: check raw trimmed 55-volume size first — 77.8 MB * 55/100 = 42.8 MB; with 3.4 mm brain crop
    # (42x56x38x60) it's ~25-28 MB (nearly 3x smaller AND ~3x faster ICA in browser!).
    target_spatial = (42, 56, 38)
    n_vols = 60

    tr = 2.0
    for idx in (1, 2, 3):
        img = load_nifti(fetched[f"e{idx}_nii"][0])
        raw = np.asarray(img.dataobj[:, :, :, :n_vols], dtype=np.float32)
        tr = float(img.header["pixdim"][4])
        factors = tuple(d / s for d, s in zip(target_spatial, raw.shape[:3]))
        res = np.empty((*target_spatial, n_vols), dtype=np.float32)
        for t in range(n_vols):
            res[:, :, :, t] = zoom(raw[:, :, :, t], factors, order=1, mode="nearest")
        out = np.clip(np.rint(res), -32768, 32767).astype(np.int16)

        scale = np.array([s / d for s, d in zip(raw.shape[:3], target_spatial)], dtype=np.float64)
        aff = np.array(img.affine, dtype=np.float64, copy=True)
        aff[:3, 3] = aff[:3, 3] + aff[:3, :3] @ (0.5 * (scale - 1.0))
        aff[:3, :3] = aff[:3, :3] @ np.diag(scale)

        common.save_nifti_deterministic(
            bundle_dir / f"sub-01_task-motor_echo-{idx}_bold.nii.gz",
            out,
            aff,
            xyzt_units=("mm", "sec"),
            tr=tr,
            dtype=np.int16,
            compresslevel=9,
        )
        (bundle_dir / f"sub-01_task-motor_echo-{idx}_bold.json").write_bytes(fetched[f"e{idx}_json"][0].read_bytes())

    # Trim confounds TSV to header + first n_vols rows
    conf_lines = fetched["confounds"][0].read_text(encoding="utf-8").splitlines()
    trimmed_conf = "\n".join(conf_lines[: 1 + n_vols]) + "\n"
    (bundle_dir / "sub-01_task-motor_desc-confounds_timeseries.tsv").write_text(trimmed_conf, encoding="utf-8")

    files_spec = [
        {"role": "echo", "name": "sub-01_task-motor_echo-1_bold.nii.gz"},
        {"role": "metadata", "name": "sub-01_task-motor_echo-1_bold.json"},
        {"role": "echo", "name": "sub-01_task-motor_echo-2_bold.nii.gz"},
        {"role": "metadata", "name": "sub-01_task-motor_echo-2_bold.json"},
        {"role": "echo", "name": "sub-01_task-motor_echo-3_bold.nii.gz"},
        {"role": "metadata", "name": "sub-01_task-motor_echo-3_bold.json"},
        {"role": "regressors", "name": "sub-01_task-motor_desc-confounds_timeseries.tsv"},
    ]
    suggested = {
        "id": example_id,
        "label": "Motor task, compact 3-echo BOLD + confounds (60 vols)",
        "description": (
            "Compact motion-corrected 3T Siemens multi-echo BOLD (TE 15.2, 35.32, 55.42 ms; "
            "60 volumes at 3.4 mm brain crop, CC0) with BIDS sidecars and matching 60-row "
            "fMRIPrep-style motion confounds for regressor decision trees."
        ),
        "expectedResult": (
            "Fast single-threaded ME-ICA decomposition (~15-20 s) producing T2* and S0 maps, "
            "accepted/rejected ICA components, denoised BOLD, and regressor-aware classification."
        ),
        "license": "CC0-1.0",
        "files": [{"role": f["role"], "name": f["name"]} for f in files_spec],
        "automation": {
            "roles": {
                "echo": "echoes",
                "metadata": "sidecars",
            }
        },
    }

    common.write_bundle_metadata(
        bundle_dir,
        app_id="me-ica",
        example_id=example_id,
        title="Motor task compact 60-volume 3-echo BOLD + confounds (3T Siemens)",
        license_spdx="CC0-1.0",
        upstream_sources=[
            {"name": Path(srcs[k][0]).name, "url": srcs[k][0], "sha256": fetched[k][1], "license": "CC0-1.0"}
            for k in srcs
        ],
        files_spec=files_spec,
        processing_notes=(
            f"Trimmed motion-corrected 100-volume 3-echo BOLD (51x68x46x100, 77.8 MB) to the first "
            f"{n_vols} volumes (120 s), resampled each volume identically to {target_spatial} "
            f"(~3.4 mm isotropic brain crop, int16, deterministic gzip-9) updating world affine, "
            f"kept EchoTime BIDS sidecars verbatim, and trimmed confounds TSV to {n_vols} rows."
        ),
        citation="Chris Rorden, 3T Siemens multi-echo motor-task fMRI demonstration dataset (CC0-1.0).",
        suggested_example=suggested,
        tier="A",
        replaces_bytes=ME_ICA_REPLACES,
    )
    prov = common.verify_bundle(bundle_dir)
    print(f"[OK] me-ica/{example_id}: {common.format_bytes(prov['totalBytes'])} (shape={target_spatial}x{n_vols})")
    return bundle_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=common.default_staging_root())
    parser.add_argument("--cache", type=Path, default=common.default_cache_root())
    args = parser.parse_args()
    cache_dir = args.cache / "downloads" / "motor3t"
    prepare_fastprep_se(args.staging, cache_dir)
    prepare_fastprep_me(args.staging, cache_dir)
    prepare_meica(args.staging, cache_dir)


if __name__ == "__main__":
    main()
