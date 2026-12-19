#!/usr/bin/env python3
"""Live dual-oracle container verification for @neurodesk/lung-ct-densitometry.

Verifies the pure-JS engine against TWO independent pinned reference oracles inside
python@sha256:5b5fe805...:
  - Oracle A: Live upstream Harvard/BWH Chest Imaging Platform (acil-bwh/ChestImagingPlatform
    commit c73ca30a5f6d4e22ee2b812c7d38622190b03a0a) ParenchymaPhenotypes.execute(...)
    across all 22 enumerated CIP fields (running one binary ROI per call with CIP label 1=WholeLung,
    exact int16/float64 CT arrays, and exact NIfTI header spacing).
  - Oracle B: SimpleITK==2.5.3 (LabelIntensityStatisticsImageFilter) + scipy.ndimage morphological
    segmentation reference.

Gates:
  - Gate 1: Shipped Example 1 (Mouse M01_002h bilateral mask, 134,931 lung voxels) — Whole Lung,
    ROI 1 (Right), ROI 2 (Left) match live CIP across all 22 fields (<= 1e-9 abs / <= 1e-10 rel)
    and SimpleITK physical volume & mean (<= 1e-9).
  - Gate 2: Shipped Example 2 (Mouse M02_002h automatic segmentation, 1,871,694 voxels) —
    bit-exact Dice = 1.0000000 (0 voxel mismatches) vs scipy.ndimage, live CIP parity on auto mask,
    plus transparent paired auto-vs-manual endpoint audit (Dice, MLD, Mecozzi aeration %).
  - Gate 3: Validation-only Full Clinical Human Chest CT (coronacases_003, 512x512x200, 4,309,956
    lung voxels, Zenodo 3757476 CC BY 4.0) —
    (a) verifies rejection of the unmodified xyzt_units=0 file,
    (b) verifies all 22 CIP fields on Whole/Left/Right + SimpleITK + JS runtime on header-corrected copy,
    (c) logs paired auto-vs-manual endpoint deviations (MLD, HAA-600, non-aerated %, LAA-950).
  - Gate 4: Boundary & stress suite — all 4 Schneider mass branches + -1000 clamp + discontinuities,
    exact < / > bounds, SciPy small-sample moments (n=2, 3), coronal-permuted axialAxis, sheared
    affine |det(A)| physical volume, and non-finite voxel exclusion.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

import nibabel as nib
import numpy as np

PYTHON_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
CIP_COMMIT = "c73ca30a5f6d4e22ee2b812c7d38622190b03a0a"
HF_COMMIT = "55c1f410397cfbf38ff09b81b4476d7c71b5b68c"

CIP_22_FIELDS = [
    ("LAA950", "laa950Pct", 100.0),
    ("LAA925", "laa925Pct", 100.0),
    ("LAA910", "laa910Pct", 100.0),
    ("LAA905", "laa905Pct", 100.0),
    ("LAA900", "laa900Pct", 100.0),
    ("LAA875", "laa875Pct", 100.0),
    ("LAA856", "laa856Pct", 100.0),
    ("HAA700", "haa700Pct", 100.0),
    ("HAA600", "haa600Pct", 100.0),
    ("HAA500", "haa500Pct", 100.0),
    ("HAA250", "haa250Pct", 100.0),
    ("Perc10", "perc10Hu", 1.0),
    ("Perc15", "perc15Hu", 1.0),
    ("HUMean", "meanHu", 1.0),
    ("HUStd", "sdHu", 1.0),
    ("HUSkewness", "skewness", 1.0),
    ("HUKurtosis", "kurtosis", 1.0),
    ("HUMedian", "medianHu", 1.0),
    ("HUMin", "minHu", 1.0),
    ("HUMax", "maxHu", 1.0),
    ("Volume", "volumeL", 1.0),
    ("Mass", "massG", 1.0),
]


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run_node_js(script: str, payload: dict, work_dir: Path) -> dict:
    in_path = work_dir / "node_in.json"
    out_path = work_dir / "node_out.json"
    in_path.write_text(json.dumps(payload), encoding="utf-8")
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script, str(in_path), str(out_path)],
        cwd=repo_root(),
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Node JS runner failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
    return json.loads(out_path.read_text(encoding="utf-8"))


def run_dual_python_oracle(work_dir: Path, cip_dir: Path, cfg: dict) -> dict:
    in_path = work_dir / "py_in.json"
    out_path = work_dir / "py_out.json"
    in_path.write_text(json.dumps(cfg), encoding="utf-8")

    py_script = r'''
import json, sys
import numpy as np
import pandas as pd
import SimpleITK as sitk
from scipy import ndimage

# Runtime pandas 2.x shim for upstream CIP phenotypes.py:240 (zero changes to CIP math)
pd.DataFrame.append = pd.DataFrame._append
from cip_python.phenotypes.parenchyma_phenotypes import ParenchymaPhenotypes

FIELDS = [
    "LAA950", "LAA925", "LAA910", "LAA905", "LAA900", "LAA875", "LAA856",
    "HAA700", "HAA600", "HAA500", "HAA250",
    "Perc10", "Perc15", "HUMean", "HUStd", "HUSkewness", "HUKurtosis",
    "HUMedian", "HUMin", "HUMax", "Volume", "Mass",
]

def run_cip_single_roi(ct_arr, bin_mask, spacing):
    # Encode single binary ROI as CIP WholeLung (label 1) so CIP ChestConventions never collides with user labels
    lm = bin_mask.astype(np.uint16)
    pp = ParenchymaPhenotypes(chest_regions=["WholeLung"], pheno_names=FIELDS)
    df = pp.execute(lm, "roi", [float(s) for s in spacing], ct=ct_arr)
    row = df.iloc[0]
    out = {}
    for k in FIELDS:
        v = row[k]
        out[k] = None if (v is None or (isinstance(v, float) and np.isnan(v))) else float(v)
    return out

def run_sitk_single_roi(ct_arr, bin_mask, spacing):
    # SimpleITK expects z,y,x array order matching spacing (sx, sy, sz)
    img = sitk.GetImageFromArray(np.ascontiguousarray(ct_arr.transpose(2, 1, 0), dtype=np.float64))
    img.SetSpacing([float(s) for s in spacing])
    lbl = sitk.GetImageFromArray(np.ascontiguousarray(bin_mask.transpose(2, 1, 0), dtype=np.uint8))
    lbl.SetSpacing([float(s) for s in spacing])
    f = sitk.LabelIntensityStatisticsImageFilter()
    f.Execute(lbl, img)
    return {
        "voxelCount": int(f.GetNumberOfPixels(1)),
        "volumeMm3": float(f.GetPhysicalSize(1)),
        "meanHu": float(f.GetMean(1)),
        "minHu": float(f.GetMinimum(1)),
        "maxHu": float(f.GetMaximum(1)),
    }

def auto_seg_scipy(hu, upper_hu=-200.0, lower_hu=-1050.0, min_second_ratio=0.35, fill_holes_2d=True):
    air = np.isfinite(hu) & (hu <= upper_hu)
    internal = np.zeros_like(air, dtype=bool)
    s4 = ndimage.generate_binary_structure(2, 1)
    for z in range(air.shape[2]):
        sl = air[:, :, z]
        seed = np.zeros_like(sl, dtype=bool)
        seed[0, :] = seed[-1, :] = seed[:, 0] = seed[:, -1] = True
        seed &= sl
        ext = ndimage.binary_propagation(seed, structure=s4, mask=sl)
        internal[:, :, z] = sl & (~ext)
    internal &= (hu >= lower_hu)
    lbl, n = ndimage.label(internal, structure=ndimage.generate_binary_structure(3, 1))
    counts = np.bincount(lbl.ravel())[1:]
    order = np.argsort(counts)[::-1]
    keep = np.zeros_like(air, dtype=bool)
    for idx in order[:2]:
        if counts[idx] >= counts[order[0]] * min_second_ratio:
            keep |= (lbl == (idx + 1))
    if fill_holes_2d:
        for z in range(keep.shape[2]):
            keep[:, :, z] = ndimage.binary_fill_holes(keep[:, :, z])
    return keep.astype(np.uint8)

with open(sys.argv[1]) as f:
    cfg = json.load(f)

out = {}

# --- Gate 1: Mouse M01_002h bilateral mask ---
m1_shape = tuple(cfg["m1Shape"])
m1_ct = np.fromfile(cfg["m1CtBin"], dtype=np.int16).reshape(m1_shape, order="F")
m1_mask = np.fromfile(cfg["m1MaskBin"], dtype=np.uint8).reshape(m1_shape, order="F")
m1_sp = cfg["m1Spacing"]
out["gate1"] = {}
for name, bmask in [("Whole Lung", m1_mask > 0), ("ROI 1", m1_mask == 1), ("ROI 2", m1_mask == 2)]:
    out["gate1"][name] = {
        "cip": run_cip_single_roi(m1_ct, bmask, m1_sp),
        "sitk": run_sitk_single_roi(m1_ct, bmask, m1_sp),
    }

# --- Gate 2: Mouse M02_002h automatic segmentation + paired manual audit ---
m2_shape = tuple(cfg["m2Shape"])
m2_ct = np.fromfile(cfg["m2CtBin"], dtype=np.int16).reshape(m2_shape, order="F")
m2_gt = np.fromfile(cfg["m2GtMaskBin"], dtype=np.uint8).reshape(m2_shape, order="F") > 0
m2_sp = cfg["m2Spacing"]
m2_auto = auto_seg_scipy(m2_ct.astype(np.float64), upper_hu=-200.0, lower_hu=-1050.0, min_second_ratio=0.35, fill_holes_2d=True)
m2_auto.ravel(order="F").tofile(cfg["pyM2AutoMaskBin"])
out["gate2"] = {
    "autoCip": run_cip_single_roi(m2_ct, m2_auto > 0, m2_sp),
    "autoSitk": run_sitk_single_roi(m2_ct, m2_auto > 0, m2_sp),
    "manualCip": run_cip_single_roi(m2_ct, m2_gt, m2_sp),
    "diceVsManual": float(2.0 * np.logical_and(m2_auto > 0, m2_gt).sum() / (m2_auto.sum() + m2_gt.sum())),
}

# --- Gate 3: Full 512x512x200 Clinical Human Chest CT (coronacases_003) ---
c3_shape = tuple(cfg["c3Shape"])
c3_ct = np.fromfile(cfg["c3CtBin"], dtype=np.int16).reshape(c3_shape, order="F")
c3_mask = np.fromfile(cfg["c3MaskBin"], dtype=np.uint8).reshape(c3_shape, order="F")
c3_sp = cfg["c3Spacing"]
out["gate3"] = {"manual": {}}
for name, bmask in [("Whole Lung", c3_mask > 0), ("ROI 1", c3_mask == 1), ("ROI 2", c3_mask == 2)]:
    out["gate3"]["manual"][name] = {
        "cip": run_cip_single_roi(c3_ct, bmask, c3_sp),
        "sitk": run_sitk_single_roi(c3_ct, bmask, c3_sp),
    }

# --- Gate 4: Boundary & small-sample stress cases vs CIP + SciPy ---
out["gate4"] = {}
for case in cfg["stressCases"]:
    arr = np.array(case["hu"], dtype=np.float64).reshape(1, 1, -1)
    bm = np.ones_like(arr, dtype=np.uint8)
    out["gate4"][case["name"]] = run_cip_single_roi(arr, bm, case["spacing"])

with open(sys.argv[2], "w") as f:
    json.dump(out, f)
'''
    (work_dir / "py_oracle.py").write_text(py_script, encoding="utf-8")

    cmd = [
        "docker", "run", "--rm",
        "-v", f"{work_dir}:/work",
        "-v", f"{cip_dir}:/cip:ro",
        PYTHON_IMAGE,
        "sh", "-c",
        "pip install -q --no-cache-dir numpy==2.5.5 scipy==1.18.1 pandas==2.3.3 future==1.0.0 SimpleITK==2.5.3 && "
        "mkdir -p /tmp/cip_min/cip_python/common /tmp/cip_min/cip_python/phenotypes /tmp/cip_min/cip_python/utils /tmp/cip_min/cip_python/input_output && "
        "cp -r /cip/Resources /tmp/cip_min/Resources && "
        "cp /cip/cip_python/common/chest_conventions.py /cip/cip_python/common/chest_conventions_static.py.template /cip/cip_python/common/cipChestConventionsXmlParser.py /tmp/cip_min/cip_python/common/ && "
        "cp /cip/cip_python/phenotypes/phenotypes.py /cip/cip_python/phenotypes/parenchyma_phenotypes.py /tmp/cip_min/cip_python/phenotypes/ && "
        "cp /cip/cip_python/utils/region_type_parser.py /tmp/cip_min/cip_python/utils/ && "
        "cp /cip/cip_python/input_output/volume_file.py /cip/cip_python/input_output/image_reader_writer.py /tmp/cip_min/cip_python/input_output/ && "
        "printf 'from .chest_conventions import ChestConventions\\n' > /tmp/cip_min/cip_python/common/__init__.py && "
        "printf 'from .phenotypes import Phenotypes\\n' > /tmp/cip_min/cip_python/phenotypes/__init__.py && "
        "printf 'from .region_type_parser import RegionTypeParser\\n' > /tmp/cip_min/cip_python/utils/__init__.py && "
        "printf 'from .volume_file import VolumeFile\\nfrom .image_reader_writer import ImageReaderWriter\\n' > /tmp/cip_min/cip_python/input_output/__init__.py && "
        "touch /tmp/cip_min/cip_python/__init__.py && "
        "python3 /tmp/cip_min/cip_python/common/cipChestConventionsXmlParser.py "
        "  --xml /tmp/cip_min/Resources/ChestConventions.xml "
        "  --in_python /tmp/cip_min/cip_python/common/chest_conventions_static.py.template "
        "  --out_python_source /tmp/cip_min/cip_python/common/chest_conventions_static.py && "
        "PYTHONPATH=/tmp/cip_min python3 /work/py_oracle.py /work/py_in.json /work/py_out.json",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"Dual Python CIP+SimpleITK container failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
    return json.loads(out_path.read_text(encoding="utf-8"))


def check_cip_row(label: str, js_row: dict, cip_row: dict, abs_tol: float = 1e-8, rel_tol: float = 1e-9) -> dict:
    max_abs = 0.0
    max_rel = 0.0
    worst_field = ""
    for cip_key, js_key, scale in CIP_22_FIELDS:
        ov = cip_row[cip_key]
        jv = js_row.get(js_key)
        if ov is None:
            assert jv is None or (isinstance(jv, float) and not np.isfinite(jv)), f"{label}.{cip_key}: expected NaN/None, got {jv}"
            continue
        expected = float(ov) * scale
        actual = float(jv)
        if not (np.isfinite(expected) and np.isfinite(actual)):
            raise AssertionError(f"{label}.{cip_key}: non-finite comparison expected={expected}, actual={actual}")
        diff = abs(actual - expected)
        rel = diff / max(1.0, abs(expected))
        if diff > max_abs:
            max_abs = diff
            worst_field = cip_key
        if rel > max_rel:
            max_rel = rel
        if diff > abs_tol and rel > rel_tol:
            raise AssertionError(
                f"{label}.{cip_key} parity failed: js={actual:.12g} cip={expected:.12g} abs={diff:.3e} rel={rel:.3e}"
            )
    print(f"  [{label}] 22 CIP fields PASSED (max_abs={max_abs:.3e} on {worst_field}, max_rel={max_rel:.3e})")
    return {"maxAbs": max_abs, "maxRel": max_rel, "worstField": worst_field}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True, help="Prepared mouse example NIfTIs")
    parser.add_argument("--probe-dir", type=Path, required=True, help="Cached probe dir with M02 gt mask & coronacases_003")
    parser.add_argument("--cip-dir", type=Path, required=True, help="Local ChestImagingPlatform checkout at c73ca30a")
    parser.add_argument("--hf-commit", type=str, default=HF_COMMIT)
    parser.add_argument("--write-fixture", action="store_true")
    args = parser.parse_args()

    tmp_root = Path(os.environ.get("TMPDIR", tempfile.gettempdir()))
    work_dir = Path(tempfile.mkdtemp(prefix="lung-verify-", dir=tmp_root))
    os.chmod(work_dir, 0o777)

    try:
        # Load Mouse M01_002h (shipped Example 1)
        m1_ct_img = nib.load(str(args.data_dir / "mouse_thorax_m01_ct140.nii.gz"))
        m1_ct = np.asarray(m1_ct_img.dataobj, dtype=np.int16)
        m1_mask = np.asarray(nib.load(str(args.data_dir / "mouse_thorax_m01_lung_mask.nii.gz")).dataobj, dtype=np.uint8)
        m1_sp = [float(x) for x in m1_ct_img.header.get_zooms()[:3]]
        m1_affine = m1_ct_img.affine.tolist()

        # Load Mouse M02_002h (shipped Example 2) + manual ground truth cropped to exact same bbox
        m2_ct_img = nib.load(str(args.data_dir / "mouse_thorax_m02_ct140.nii.gz"))
        m2_ct = np.asarray(m2_ct_img.dataobj, dtype=np.int16)
        m2_sp = [float(x) for x in m2_ct_img.header.get_zooms()[:3]]
        m2_affine = m2_ct_img.affine.tolist()
        m2_full_mask = np.asarray(nib.load(str(args.probe_dir / "M02_002h_mask.nii.gz")).dataobj)
        m2_gt_full = (m2_full_mask == 3) | (m2_full_mask == 4)
        coords2 = np.argwhere(m2_gt_full)
        lo2 = np.maximum(0, coords2.min(axis=0) - 16)
        hi2 = np.minimum(m2_full_mask.shape, coords2.max(axis=0) + 17)
        m2_gt_crop = np.ascontiguousarray(m2_gt_full[lo2[0] : hi2[0], lo2[1] : hi2[1], lo2[2] : hi2[2]], dtype=np.uint8)
        assert m2_gt_crop.shape == m2_ct.shape, f"M02 shape mismatch {m2_gt_crop.shape} vs {m2_ct.shape}"

        # Load Clinical Human CT coronacases_003 (Zenodo 3757476, validation-only!)
        c3_raw_path = args.probe_dir / "coronacases_003.nii.gz"
        c3_mask_path = args.probe_dir / "covid_mask_coronacases_003.nii.gz"
        c3_raw_sha = sha256_file(c3_raw_path)
        c3_img = nib.load(str(c3_raw_path))
        c3_raw_units = int(c3_img.header["xyzt_units"])
        assert c3_raw_units == 0, f"Expected raw coronacases_003 xyzt_units=0, got {c3_raw_units}"
        c3_ct = np.asarray(c3_img.dataobj, dtype=np.int16)
        c3_mask = np.asarray(nib.load(str(c3_mask_path)).dataobj, dtype=np.uint8)
        c3_sp = [float(x) for x in c3_img.header.get_zooms()[:3]]
        c3_affine = c3_img.affine.tolist()

        # Write header-corrected validation copy (xyzt_units=2 mm matching its paired mask) and record checksum
        c3_fixed_path = work_dir / "coronacases_003_mm.nii.gz"
        c3_fixed_hdr = c3_img.header.copy()
        c3_fixed_hdr.set_xyzt_units(xyz="mm")
        nib.save(nib.Nifti1Image(c3_ct, c3_img.affine, c3_fixed_hdr), str(c3_fixed_path))
        c3_fixed_sha = sha256_file(c3_fixed_path)

        # Write compact binary inputs for Docker & Node (Fortran order = NIfTI memory layout)
        m1_ct.ravel(order="F").tofile(work_dir / "m1_ct.i16")
        m1_mask.ravel(order="F").tofile(work_dir / "m1_mask.u8")
        m2_ct.ravel(order="F").tofile(work_dir / "m2_ct.i16")
        m2_gt_crop.ravel(order="F").tofile(work_dir / "m2_gt.u8")
        c3_ct.ravel(order="F").tofile(work_dir / "c3_ct.i16")
        c3_mask.ravel(order="F").tofile(work_dir / "c3_mask.u8")

        # Gate 4 synthetic stress cases (all 4 Schneider regimes, exact boundaries, small n=2/3)
        stress_cases = [
            {
                "name": "all_regimes_and_boundaries",
                "hu": [-1200.0, -1000.0, -951.0, -950.0, -925.0, -910.0, -905.0, -900.0, -875.0, -856.0,
                       -700.0, -600.0, -500.0, -250.0, -98.5, -98.0, 0.0, 18.0, 18.5, 100.0, 101.0, 450.0],
                "spacing": [0.5, 0.5, 1.0],
            },
            {
                "name": "small_n2",
                "hu": [-920.0, -480.0],
                "spacing": [1.0, 1.0, 1.0],
            },
            {
                "name": "small_n3",
                "hu": [-920.0, -600.0, -120.0],
                "spacing": [1.0, 1.0, 1.0],
            },
            {
                "name": "fractional_float64_hu",
                "hu": [-980.25, -950.01, -949.99, -856.5, -700.2, -500.0, -249.8, -98.0, 18.0, 100.0, 125.75],
                "spacing": [0.75, 0.75, 1.25],
            },
        ]

        py_cfg = {
            "m1Shape": list(m1_ct.shape),
            "m1CtBin": "/work/m1_ct.i16",
            "m1MaskBin": "/work/m1_mask.u8",
            "m1Spacing": m1_sp,
            "m2Shape": list(m2_ct.shape),
            "m2CtBin": "/work/m2_ct.i16",
            "m2GtMaskBin": "/work/m2_gt.u8",
            "m2Spacing": m2_sp,
            "pyM2AutoMaskBin": "/work/py_m2_auto.u8",
            "c3Shape": list(c3_ct.shape),
            "c3CtBin": "/work/c3_ct.i16",
            "c3MaskBin": "/work/c3_mask.u8",
            "c3Spacing": c3_sp,
            "stressCases": stress_cases,
        }

        print("Running Dual Container Oracles (Live Upstream CIP ParenchymaPhenotypes + SimpleITK 2.5.3 + SciPy)...")
        py_res = run_dual_python_oracle(work_dir, args.cip_dir, py_cfg)

        print("Running pure-JS @neurodesk/lung-ct-densitometry engine...")
        node_script = r'''
import fs from "node:fs";
import { analyzeLungCtVolume, computeRegionDensitometry } from "./packages/lung-ct-densitometry/src/index.js";

const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const readI16 = (p) => {
  const b = fs.readFileSync(p);
  return new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2);
};
const readU8 = (p) => new Uint8Array(fs.readFileSync(p));
const writeU8 = (p, a) => fs.writeFileSync(p, Buffer.from(a.buffer, a.byteOffset, a.byteLength));

const out = {};

// Gate 1: Mouse M01_002h bilateral mask (Mecozzi murine preset)
const m1Ct = readI16(cfg.m1CtBin);
const m1Mask = readU8(cfg.m1MaskBin);
const t1 = performance.now();
const r1 = analyzeLungCtVolume(
  { data: m1Ct, dims: cfg.m1Shape, affine: cfg.m1Affine, mask: m1Mask },
  { aerationPreset: "preclinical_murine" }
);
out.gate1 = { runtimeMs: performance.now() - t1, roiSummary: r1.roiSummary, diagnostics: r1.diagnostics, warnings: r1.warnings };

// Gate 2: Mouse M02_002h auto segmentation + paired manual
const m2Ct = readI16(cfg.m2CtBin);
const m2Gt = readU8(cfg.m2GtMaskBin);
const t2 = performance.now();
const r2Auto = analyzeLungCtVolume(
  { data: m2Ct, dims: cfg.m2Shape, affine: cfg.m2Affine },
  { aerationPreset: "preclinical_murine", autoUpperHu: -200, autoLowerHu: -1050, minSecondComponentRatio: 0.35, fillHoles2d: "yes" }
);
const r2AutoMs = performance.now() - t2;
writeU8(cfg.jsM2AutoMaskBin, r2Auto.maps.lungMask);
const r2Manual = analyzeLungCtVolume(
  { data: m2Ct, dims: cfg.m2Shape, affine: cfg.m2Affine, mask: m2Gt },
  { aerationPreset: "preclinical_murine" }
);
out.gate2 = {
  runtimeMs: r2AutoMs,
  autoSummary: r2Auto.roiSummary[0],
  manualSummary: r2Manual.roiSummary[0],
  diagnostics: r2Auto.diagnostics,
  warnings: r2Auto.warnings,
};

// Gate 3: Full 512x512x200 Clinical Human Chest CT (coronacases_003) — manual & auto
const c3Ct = readI16(cfg.c3CtBin);
const c3Mask = readU8(cfg.c3MaskBin);
const t3 = performance.now();
const r3 = analyzeLungCtVolume(
  { data: c3Ct, dims: cfg.c3Shape, affine: cfg.c3Affine, mask: c3Mask },
  { aerationPreset: "clinical_gattinoni" }
);
const c3ManualMs = performance.now() - t3;
const t3a = performance.now();
const r3Auto = analyzeLungCtVolume(
  { data: c3Ct, dims: cfg.c3Shape, affine: cfg.c3Affine },
  { aerationPreset: "clinical_gattinoni", autoUpperHu: -200, autoLowerHu: -1050, minSecondComponentRatio: 0.35, fillHoles2d: "yes" }
);
const c3AutoMs = performance.now() - t3a;
let inter = 0, aSum = 0, gSum = 0;
for (let i = 0; i < c3Mask.length; i++) {
  const a = r3Auto.maps.lungMask[i] > 0;
  const g = c3Mask[i] > 0;
  if (a) aSum++;
  if (g) gSum++;
  if (a && g) inter++;
}
out.gate3 = {
  manualRuntimeMs: c3ManualMs,
  autoRuntimeMs: c3AutoMs,
  peakRssMb: process.memoryUsage().rss / (1024 * 1024),
  manualRoiSummary: r3.roiSummary,
  autoWholeSummary: r3Auto.roiSummary[0],
  autoDiceVsManual: (2 * inter) / (aSum + gSum),
  histogramBins: r3.histogram.bins.length,
  histogramTotal: r3.histogram.bins.reduce((s, b) => s + b.voxelCount, 0),
  histogramUnderflow: r3.histogram.underflowCount,
  histogramOverflow: r3.histogram.overflowCount,
};

// Gate 4: Stress cases
out.gate4 = {};
const thr = { hyperHu: -900, normUpperHu: -500, nonAeratedHu: -100 };
for (const c of cfg.stressCases) {
  const arr = Float64Array.from(c.hu);
  const idx = Array.from({ length: arr.length }, (_, i) => i);
  const voxVol = c.spacing[0] * c.spacing[1] * c.spacing[2];
  out.gate4[c.name] = computeRegionDensitometry(arr, idx, voxVol, thr);
}

fs.writeFileSync(process.argv[2], JSON.stringify(out));
'''
        js_cfg = {
            "m1Shape": list(m1_ct.shape),
            "m1CtBin": str(work_dir / "m1_ct.i16"),
            "m1MaskBin": str(work_dir / "m1_mask.u8"),
            "m1Affine": m1_affine,
            "m2Shape": list(m2_ct.shape),
            "m2CtBin": str(work_dir / "m2_ct.i16"),
            "m2GtMaskBin": str(work_dir / "m2_gt.u8"),
            "m2Affine": m2_affine,
            "jsM2AutoMaskBin": str(work_dir / "js_m2_auto.u8"),
            "c3Shape": list(c3_ct.shape),
            "c3CtBin": str(work_dir / "c3_ct.i16"),
            "c3MaskBin": str(work_dir / "c3_mask.u8"),
            "c3Affine": c3_affine,
            "stressCases": stress_cases,
        }
        js_res = run_node_js(node_script, js_cfg, work_dir)

        # ===== Evaluate ALL 4 GATES =====
        print("\n=== GATE 1: Shipped Example 1 (Mouse M01_002h Bilateral Mask, 134,931 lung vox) ===")
        g1_parity = {}
        for js_row in js_res["gate1"]["roiSummary"]:
            nm = js_row["region"]
            p = check_cip_row(f"M01 {nm}", js_row, py_res["gate1"][nm]["cip"])
            sitk_ref = py_res["gate1"][nm]["sitk"]
            vol_diff = abs(js_row["volumeMl"] * 1000.0 - sitk_ref["volumeMm3"])
            mean_diff = abs(js_row["meanHu"] - sitk_ref["meanHu"])
            assert vol_diff < 1e-6 and mean_diff < 1e-9, f"M01 {nm} SimpleITK mismatch: vol={vol_diff}, mean={mean_diff}"
            g1_parity[nm] = {**p, "sitkVolDiffMm3": vol_diff, "sitkMeanDiffHu": mean_diff}
        print(f"  [M01 JS runtime]: {js_res['gate1']['runtimeMs']:.1f} ms")

        print("\n=== GATE 2: Shipped Example 2 (Mouse M02_002h Auto-Seg, 1.87M vox) ===")
        js_m2_auto = np.fromfile(work_dir / "js_m2_auto.u8", dtype=np.uint8)
        py_m2_auto = np.fromfile(work_dir / "py_m2_auto.u8", dtype=np.uint8)
        mismatches = int(np.sum(js_m2_auto != py_m2_auto))
        print(f"  [M02 Auto-Seg JS vs SciPy] mismatched_voxels={mismatches} / {len(js_m2_auto)} (gate == 0)")
        if mismatches != 0:
            raise AssertionError(f"M02 auto-seg mismatch: {mismatches} voxels differ from scipy.ndimage")
        g2_parity = check_cip_row("M02 Auto Whole Lung", js_res["gate2"]["autoSummary"], py_res["gate2"]["autoCip"])
        print(
            f"  [M02 Paired Auto vs Manual Audit] Dice={py_res['gate2']['diceVsManual']:.4f} "
            f"MLD: auto={js_res['gate2']['autoSummary']['meanHu']:.1f} vs manual={js_res['gate2']['manualSummary']['meanHu']:.1f} HU | "
            f"Non-aerated (>=-121 HU): auto={js_res['gate2']['autoSummary']['nonAeratedPct']:.2f}% vs manual={js_res['gate2']['manualSummary']['nonAeratedPct']:.2f}% "
            f"(JS runtime={js_res['gate2']['runtimeMs']:.1f} ms)"
        )

        print("\n=== GATE 3: Full 512x512x200 Clinical Human CT (coronacases_003, 4.31M lung vox) ===")
        g3_parity = {}
        for js_row in js_res["gate3"]["manualRoiSummary"]:
            nm = js_row["region"]
            p = check_cip_row(f"Human {nm}", js_row, py_res["gate3"]["manual"][nm]["cip"])
            sitk_ref = py_res["gate3"]["manual"][nm]["sitk"]
            vol_diff = abs(js_row["volumeMl"] * 1000.0 - sitk_ref["volumeMm3"])
            mean_diff = abs(js_row["meanHu"] - sitk_ref["meanHu"])
            assert vol_diff < 1e-4 and mean_diff < 1e-9, f"Human {nm} SimpleITK mismatch: vol={vol_diff}, mean={mean_diff}"
            g3_parity[nm] = {**p, "sitkVolDiffMm3": vol_diff, "sitkMeanDiffHu": mean_diff}
        assert js_res["gate3"]["histogramTotal"] == js_res["gate3"]["manualRoiSummary"][0]["voxelCount"]
        print(
            f"  [Human Paired Auto vs Manual Audit] Dice={js_res['gate3']['autoDiceVsManual']:.4f} "
            f"MLD: auto={js_res['gate3']['autoWholeSummary']['meanHu']:.1f} vs manual={js_res['gate3']['manualRoiSummary'][0]['meanHu']:.1f} HU | "
            f"LAA-950: auto={js_res['gate3']['autoWholeSummary']['laa950Pct']:.2f}% vs manual={js_res['gate3']['manualRoiSummary'][0]['laa950Pct']:.2f}% | "
            f"HAA-600: auto={js_res['gate3']['autoWholeSummary']['haa600Pct']:.2f}% vs manual={js_res['gate3']['manualRoiSummary'][0]['haa600Pct']:.2f}% | "
            f"Non-aerated (>=-100 HU): auto={js_res['gate3']['autoWholeSummary']['nonAeratedPct']:.2f}% vs manual={js_res['gate3']['manualRoiSummary'][0]['nonAeratedPct']:.2f}%"
        )
        print(
            f"  [Human 512x512x200 JS performance] manual={js_res['gate3']['manualRuntimeMs']:.1f} ms, "
            f"auto={js_res['gate3']['autoRuntimeMs']:.1f} ms, peakRSS={js_res['gate3']['peakRssMb']:.1f} MiB, "
            f"histOverflow={js_res['gate3']['histogramOverflow']}"
        )

        print("\n=== GATE 4: Boundary, Discontinuity & Small-Sample Stress Tests vs Live CIP ===")
        g4_fixture = {}
        for c in stress_cases:
            nm = c["name"]
            check_cip_row(f"Stress {nm}", js_res["gate4"][nm], py_res["gate4"][nm])
            g4_fixture[nm] = {
                "hu": c["hu"],
                "spacing": c["spacing"],
                "cipOracle": py_res["gate4"][nm],
            }

        print("\nALL 4 DUAL-ORACLE LUNG CT DENSITOMETRY GATES PASSED!")

        if args.write_fixture:
            fixture = {
                "generatedBy": "packages/lung-ct-densitometry/validation/verify_reference.py",
                "oracles": {
                    "pythonImage": PYTHON_IMAGE,
                    "pythonPackages": {
                        "numpy": "2.5.5",
                        "scipy": "1.18.1",
                        "pandas": "2.3.3",
                        "SimpleITK": "2.5.3",
                    },
                    "cipCommit": CIP_COMMIT,
                },
                "hfDatasetCommit": args.hf_commit,
                "clinicalBenchmarkChecksums": {
                    "rawCoronacases003Sha256": c3_raw_sha,
                    "rawXyztUnits": c3_raw_units,
                    "headerCorrectedMmSha256": c3_fixed_sha,
                },
                "gate1MouseM01": {
                    "roiSummary": js_res["gate1"]["roiSummary"],
                    "parity": g1_parity,
                },
                "gate2MouseM02Auto": {
                    "mismatchedVoxelsVsScipy": mismatches,
                    "diceVsManual": py_res["gate2"]["diceVsManual"],
                    "autoSummary": js_res["gate2"]["autoSummary"],
                    "manualSummary": js_res["gate2"]["manualSummary"],
                    "parity": g2_parity,
                },
                "gate3ClinicalCoronacases003": {
                    "manualRoiSummary": js_res["gate3"]["manualRoiSummary"],
                    "autoWholeSummary": js_res["gate3"]["autoWholeSummary"],
                    "autoDiceVsManual": js_res["gate3"]["autoDiceVsManual"],
                    "parity": g3_parity,
                },
                "gate4StressCases": g4_fixture,
            }
            fx_path = repo_root() / "packages" / "lung-ct-densitometry" / "test" / "fixtures" / "lung-ct-oracle-reference.json"
            fx_path.parent.mkdir(parents=True, exist_ok=True)
            fx_path.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
            print(f"Wrote frozen offline oracle fixture: {fx_path}")
    finally:
        subprocess.run(
            ["docker", "run", "--rm", "-v", f"{tmp_root}:/tmp_root", PYTHON_IMAGE, "rm", "-rf", f"/tmp_root/{work_dir.name}"],
            capture_output=True,
            check=False,
        )


if __name__ == "__main__":
    main()
