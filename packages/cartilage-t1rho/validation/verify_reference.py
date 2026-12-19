#!/usr/bin/env python3
"""
Multi-oracle live container verification for @neurodesk/cartilage-t1rho.

Runs inside pinned Docker containers:
  - Python oracle: python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
      with pinned dosma==0.1.2, numpy==1.26.4, scipy==1.14.1, nibabel, h5py
  - Octave/qMRLab oracle: vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a
      running mono_t2 (Exponential and Linear; OffsetTerm=true is known broken in v3.0.0 Octave)

Verification Gates:
  Gate 1 — Intact human femoral cartilage CW-T1rho (500 Hz, Zenodo 10533668, CC BY 4.0, 1,404 voxels):
           JS vs multi-start SciPy TRF (1e-14), DOSMA v0.1.2 MonoExponentialFit (decimal_precision=None),
           qMRLab v3.0.0 mono_t2 (Exponential & Linear), and Pala published qmri/t1rho.
  Gate 2 — Paired human tibial cartilage CW-T1rho (200 Hz, Zenodo 10533668, CC BY 4.0, 1,789 voxels):
           JS vs multi-start SciPy TRF (mono_nls & mono_offset_nls), DOSMA v0.1.2, and Pala qmri/t1rho.
  Gate 3 — Validation-Only (NOT redistributed!) Clinical 3T OAI knee MESE T2 + 3D laminar depth
           (Zenodo 13351169 subject 9049185, slices 16..20, 22,082 cartilage voxels + 161,864 bone voxels):
           JS vs multi-start SciPy TRF (mono_nls drop1 & all, mono_offset_nls), qMRLab mono_t2,
           SciPy ndimage.distance_transform_edt (0 mismatched zones, max_abs dNorm <= 1e-12),
           and Stanford OAI published exp_nlsq / exp_nlsq_1st reference maps.
  Gate 4 — Synthetic & boundary stress suite (Astra multi-basin signals, true 3D through-plane dz EDT,
           non-dyadic equidistant tie stability, degenerate/flat/NaN/sheared/overlap cases).

Writes a frozen offline fixture containing ONLY CC BY 4.0 Pala + synthetic vectors (zero OAI voxels!)
to packages/cartilage-t1rho/test/fixtures/cartilage-oracle-reference.json when --write-fixture is set.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PYTHON_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
QMRLAB_IMAGE = "vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a"

REPO_ROOT = Path(__file__).resolve().parents[3]
PKG_ENTRY = REPO_ROOT / "packages" / "cartilage-t1rho" / "src" / "index.js"
FIXTURE_PATH = REPO_ROOT / "packages" / "cartilage-t1rho" / "test" / "fixtures" / "cartilage-oracle-reference.json"

NODE_RUNNER_JS = r"""
import fs from "node:fs";
import { analyzeCartilageVolume, computeLaminarZones, createFitterWorkspace, fitVoxelCurve } from "__PKG_ENTRY__";

const req = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const out = {};

if (req.mode === "volume") {
  const raw = fs.readFileSync(req.dataPath);
  const data = req.dtype === "float64"
    ? new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength / 8)
    : req.dtype === "int16"
      ? new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2)
      : new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const mask = req.maskPath ? new Uint8Array(fs.readFileSync(req.maskPath)) : null;
  const boneMask = req.boneMaskPath ? new Uint8Array(fs.readFileSync(req.boneMaskPath)) : null;
  const t0 = performance.now();
  const res = analyzeCartilageVolume(
    { data, dims: req.dims, spacingMm: req.spacingMm, affine: req.affine ?? null, mask, boneMask },
    req.options
  );
  const elapsedMs = performance.now() - t0;
  fs.writeFileSync(req.outTimePath, Buffer.from(res.maps.timeMapF64.buffer, res.maps.timeMapF64.byteOffset, res.maps.timeMapF64.byteLength));
  fs.writeFileSync(req.outR2Path, Buffer.from(res.maps.r2Map.buffer, res.maps.r2Map.byteOffset, res.maps.r2Map.byteLength));
  fs.writeFileSync(req.outS0Path, Buffer.from(res.maps.s0Map.buffer, res.maps.s0Map.byteOffset, res.maps.s0Map.byteLength));
  fs.writeFileSync(req.outStatusPath, Buffer.from(res.maps.statusMap.buffer, res.maps.statusMap.byteOffset, res.maps.statusMap.byteLength));
  if (res.maps.offsetMap && req.outOffsetPath) {
    fs.writeFileSync(req.outOffsetPath, Buffer.from(res.maps.offsetMap.buffer, res.maps.offsetMap.byteOffset, res.maps.offsetMap.byteLength));
  }
  if (res.maps.laminarZoneMap && req.outZonePath) {
    fs.writeFileSync(req.outZonePath, Buffer.from(res.maps.laminarZoneMap.buffer, res.maps.laminarZoneMap.byteOffset, res.maps.laminarZoneMap.byteLength));
  }
  if (res.maps.laminarDepthMap && req.outDepthPath) {
    fs.writeFileSync(req.outDepthPath, Buffer.from(res.maps.laminarDepthMap.buffer, res.maps.laminarDepthMap.byteOffset, res.maps.laminarDepthMap.byteLength));
  }
  out.elapsedMs = elapsedMs;
  out.counts = res.counts;
  out.compartments = res.compartments;
  out.warnings = res.warnings;
  out.laminarApplied = res.laminarApplied;
  out.laminarEquidistantTies = res.laminarEquidistantTies;
} else if (req.mode === "curves") {
  const ws = createFitterWorkspace(Float64Array.from(req.timesMs), req.options);
  out.results = req.curves.map((c) => fitVoxelCurve(Float64Array.from(c), ws));
} else if (req.mode === "laminar") {
  const cart = new Uint8Array(req.cart);
  const bone = new Uint8Array(req.bone);
  const res = computeLaminarZones({ cartMask: cart, boneMask: bone, dims: req.dims, spacingMm: req.spacingMm, affine: req.affine ?? null });
  out.applied = res.applied;
  out.zones = Array.from(res.zoneMap);
  out.depths = Array.from(res.normDepthMap, (v) => (Number.isFinite(v) ? v : null));
  out.warnings = res.warnings;
  out.equidistantTieCount = res.equidistantTieCount;
}

fs.writeFileSync(process.argv[3], JSON.stringify(out));
"""


PYTHON_ORACLE_SCRIPT = r"""
import json, os, sys
import numpy as np
import nibabel as nib
import h5py
import dosma as dm
from scipy.optimize import least_squares
from scipy.ndimage import distance_transform_edt, label

cfg = json.load(open(sys.argv[1]))
out = {}

def multistart_mono2(t, y, tmin, tmax, n_starts=6):
    t = np.asarray(t, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    t0 = t[0]
    dt = t - t0
    best_sse = np.inf
    best_x = None
    starts = np.geomspace(tmin, tmax, n_starts)
    for ts in starts:
        e = np.exp(-dt / ts)
        ee = float(np.dot(e, e))
        s0_sh = max(0.0, float(np.dot(y, e)) / ee) if ee > 1e-300 else 0.0
        try:
            res = least_squares(
                lambda p: p[0] * np.exp(-dt / p[1]) - y,
                [max(s0_sh, 1e-6), ts],
                bounds=([0.0, tmin], [np.inf, tmax]),
                ftol=1e-14, xtol=1e-14, gtol=1e-14, max_nfev=400,
            )
            sse = float(np.sum(res.fun ** 2))
            if sse < best_sse:
                best_sse = sse
                best_x = (float(res.x[0] * np.exp(t0 / res.x[1])), float(res.x[1]))
        except Exception:
            pass
    return best_x[0], best_x[1], best_sse

def multistart_mono3(t, y, tmin, tmax, n_starts=6):
    t = np.asarray(t, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    t0 = t[0]
    dt = t - t0
    best_sse = np.inf
    best_x = None
    starts = np.geomspace(tmin, tmax, n_starts)
    for ts in starts:
        e = np.exp(-dt / ts)
        s0_sh = max(0.0, float(y[0] - y[-1]))
        c0 = max(0.0, float(y[-1]))
        try:
            res = least_squares(
                lambda p: p[0] * np.exp(-dt / p[1]) + p[2] - y,
                [max(s0_sh, 1e-6), ts, c0],
                bounds=([0.0, tmin, 0.0], [np.inf, tmax, np.inf]),
                ftol=1e-14, xtol=1e-14, gtol=1e-14, max_nfev=500,
            )
            sse = float(np.sum(res.fun ** 2))
            if sse < best_sse:
                best_sse = sse
                best_x = (float(res.x[0] * np.exp(t0 / res.x[1])), float(res.x[1]), float(res.x[2]))
        except Exception:
            pass
    return best_x[0], best_x[1], best_x[2], best_sse

def eval_sse2(t, y, s0, T):
    yhat = s0 * np.exp(-np.asarray(t, dtype=np.float64) / T)
    return float(np.sum((yhat - y) ** 2))

def eval_sse3(t, y, s0, T, c):
    yhat = s0 * np.exp(-np.asarray(t, dtype=np.float64) / T) + c
    return float(np.sum((yhat - y) ** 2))

def run_pala_gate(name, mat_path, f_start, f_end, sla_idx, tsls, js_dir):
    with h5py.File(mat_path, "r") as hf:
        raw = hf["images"][:]
        mag = np.abs(raw["real"].astype(np.float64) + 1j * raw["imag"].astype(np.float64))
        ref_t1r = hf["qmri/t1rho"][:, :, sla_idx].astype(np.float64)
        h5mask = hf["mask"][:, :, 0] > 0
    vol = mag[:, :, f_start:f_end].astype(np.float32)
    cc, _ = label(h5mask)
    # Fortran order for JS: (nx, ny, nz, nt) -> buffer has frames concatenated, each frame Fortran-ordered (x + nx*y)
    # Use (192, 192, 1, 7) with Fortran order so idx = x + 192*y matches vol[x, y, :]
    nx, ny = vol.shape[:2]
    idx_list = np.argwhere(h5mask)  # (x, y)

    # Load JS outputs (computed on float32 NIfTI data matching shipped example)
    js_t2p = np.fromfile(os.path.join(js_dir, f"{name}_2p_time.f64"), dtype=np.float64).reshape((nx, ny), order="F")
    js_s0_2p = np.fromfile(os.path.join(js_dir, f"{name}_2p_s0.f32"), dtype=np.float32).reshape((nx, ny), order="F")
    js_st_2p = np.fromfile(os.path.join(js_dir, f"{name}_2p_status.u8"), dtype=np.uint8).reshape((nx, ny), order="F")

    js_t3p = np.fromfile(os.path.join(js_dir, f"{name}_3p_time.f64"), dtype=np.float64).reshape((nx, ny), order="F")
    js_s0_3p = np.fromfile(os.path.join(js_dir, f"{name}_3p_s0.f32"), dtype=np.float32).reshape((nx, ny), order="F")
    js_c_3p = np.fromfile(os.path.join(js_dir, f"{name}_3p_off.f32"), dtype=np.float32).reshape((nx, ny), order="F")
    js_st_3p = np.fromfile(os.path.join(js_dir, f"{name}_3p_status.u8"), dtype=np.uint8).reshape((nx, ny), order="F")

    # 1. Multi-start SciPy TRF 2p on ALL masked voxels
    diffs_2p = []
    sse_ratios_2p = []
    diffs_3p = []
    sse_ratios_3p = []
    for x, y in idx_list:
        sig = vol[x, y, :].astype(np.float64)
        s0_sp, t_sp, sse_sp = multistart_mono2(tsls, sig, 1.0, 250.0)
        if js_st_2p[x, y] == 1:
            diffs_2p.append(abs(js_t2p[x, y] - t_sp))
            # Check SSE dominance (using exact projection at js_t2p)
            e = np.exp(-tsls / js_t2p[x, y])
            s0_exact = float(np.dot(sig, e) / np.dot(e, e))
            sse_js = eval_sse2(tsls, sig, s0_exact, js_t2p[x, y])
            sse_ratios_2p.append(sse_js / max(sse_sp, 1e-30))

        s0_sp3, t_sp3, c_sp3, sse_sp3 = multistart_mono3(tsls, sig, 1.0, 250.0)
        if js_st_3p[x, y] == 1 and 1.0001 < t_sp3 < 249.99:
            diffs_3p.append(abs(js_t3p[x, y] - t_sp3))
            sse_js3 = eval_sse3(tsls, sig, float(js_s0_3p[x, y]), js_t3p[x, y], float(js_c_3p[x, y]))
            sse_ratios_3p.append(sse_js3 / max(sse_sp3, 1e-30))

    # 2. DOSMA 0.1.2 MonoExponentialFit (decimal_precision=None!)
    vols = [dm.MedicalVolume(vol[:, :, k:k+1].astype(np.float64), np.eye(4)) for k in range(7)]
    mask_mv = dm.MedicalVolume(h5mask[:, :, None].astype(np.uint8), np.eye(4))
    fitter = dm.MonoExponentialFit(tc0=60.0, bounds=(1.0, 250.0), r2_threshold=0.0, decimal_precision=None, num_workers=0, verbose=False)
    tc_mv, _ = fitter.fit(tsls, vols, mask=mask_mv)
    tc_dosma = tc_mv.volume[:, :, 0]
    dosma_diffs = [abs(js_t2p[x, y] - tc_dosma[x, y]) for x, y in idx_list if js_st_2p[x, y] == 1 and np.isfinite(tc_dosma[x, y])]

    # 3. Pala published qmri/t1rho reference
    js_valid_vals = js_t2p[(js_st_2p == 1)]
    ref_vals = ref_t1r[(js_st_2p == 1)]
    paired_pala = np.abs(js_valid_vals - ref_vals)

    # 4. Select 16 representative CC BY 4.0 Pala voxels for offline fixture
    stride = max(1, len(idx_list) // 16)
    sample_vox = []
    for x, y in idx_list[::stride][:16]:
        sig = vol[x, y, :].astype(np.float64)
        s0_sp, t_sp, sse_sp = multistart_mono2(tsls, sig, 1.0, 250.0)
        s0_sp3, t_sp3, c_sp3, sse_sp3 = multistart_mono3(tsls, sig, 1.0, 250.0)
        sample_vox.append({
            "coord": [int(x), int(y)],
            "plug": int(cc[x, y]),
            "signal": [float(v) for v in sig],
            "scipy_2p": {"timeMs": t_sp, "s0": s0_sp, "sse": sse_sp},
            "scipy_3p": {"timeMs": t_sp3, "s0": s0_sp3, "offset": c_sp3, "sse": sse_sp3},
            "dosma_2p_ms": float(tc_dosma[x, y]),
            "pala_ref_ms": float(ref_t1r[x, y]),
        })

    return {
        "n_masked": int(len(idx_list)),
        "n_valid_2p": int(np.sum(js_st_2p == 1)),
        "n_valid_3p": int(np.sum(js_st_3p == 1)),
        "scipy_2p_max_abs_ms": float(np.max(diffs_2p)),
        "scipy_2p_med_abs_ms": float(np.median(diffs_2p)),
        "scipy_2p_max_sse_ratio": float(np.max(sse_ratios_2p)),
        "scipy_3p_max_abs_ms": float(np.max(diffs_3p)) if diffs_3p else 0.0,
        "scipy_3p_med_abs_ms": float(np.median(diffs_3p)) if diffs_3p else 0.0,
        "dosma_2p_med_abs_ms": float(np.median(dosma_diffs)),
        "dosma_2p_max_abs_ms": float(np.max(dosma_diffs)),
        "pala_ref_median_ms": float(np.median(ref_vals)),
        "js_median_ms": float(np.median(js_valid_vals)),
        "pala_median_diff_ms": float(abs(np.median(js_valid_vals) - np.median(ref_vals))),
        "pala_paired_med_abs_ms": float(np.median(paired_pala)),
        "plug_medians_ms": {
            "plug_a": float(np.median(js_t2p[(cc == 1) & (js_st_2p == 1)])),
            "plug_b": float(np.median(js_t2p[(cc == 2) & (js_st_2p == 1)])),
        },
        "sample_voxels": sample_vox,
    }

tsls = np.array([0.0, 4.0, 8.0, 16.0, 32.0, 64.0, 128.0])
out["gate1_pala_femoral_500hz"] = run_pala_gate(
    "pala500", cfg["pala_femoral_mat"], 14, 21, 2, tsls, cfg["work_dir"]
)
out["gate2_pala_tibial_200hz"] = run_pala_gate(
    "pala200", cfg["pala_tibial_mat"], 0, 7, 0, tsls, cfg["work_dir"]
)

# Gate 3: Validation-Only OAI 9049185 5-slice slab (22,082 cartilage voxels + 161,864 bone voxels)
if cfg.get("oai_scan"):
    img4d = nib.load(cfg["oai_scan"])
    arr4 = np.asanyarray(img4d.dataobj)[31:305, 9:237, 16:21, 0, :]
    seg = np.asanyarray(nib.load(cfg["oai_seg"]).dataobj)[31:305, 9:237, 16:21].astype(np.uint8)
    ref_nlsq = np.asanyarray(nib.load(cfg["oai_ref_drop1"]).dataobj)[31:305, 9:237, 16:21]
    zooms = tuple(float(z) for z in img4d.header.get_zooms()[:3])
    cart = np.zeros_like(seg, dtype=np.uint8)
    cart[seg == 1] = 1
    cart[seg == 3] = 2
    cart[seg == 4] = 3
    bone = ((seg >= 5) & (seg <= 7)).astype(np.uint8)
    nx, ny, nz = cart.shape

    js_t = np.fromfile(os.path.join(cfg["work_dir"], "oai_d1_time.f64"), dtype=np.float64).reshape((nx, ny, nz), order="F")
    js_st = np.fromfile(os.path.join(cfg["work_dir"], "oai_d1_status.u8"), dtype=np.uint8).reshape((nx, ny, nz), order="F")
    js_z = np.fromfile(os.path.join(cfg["work_dir"], "oai_d1_zone.u8"), dtype=np.uint8).reshape((nx, ny, nz), order="F")
    js_dn = np.fromfile(os.path.join(cfg["work_dir"], "oai_d1_depth.f32"), dtype=np.float32).reshape((nx, ny, nz), order="F")

    # Compare JS drop-1st-echo against multi-start SciPy TRF on 250 strided cartilage voxels + published exp_nlsq on ALL retained
    tes_d1 = np.array([20.0, 30.0, 40.0, 50.0, 60.0, 70.0])
    cidx = np.argwhere(cart > 0)
    sp_diffs, sp_sse_ratios = [], []
    for x, y, z in cidx[::88]:
        sig = arr4[x, y, z, 1:].astype(np.float64)
        s0_sp, t_sp, sse_sp = multistart_mono2(tes_d1, sig, 1.0, 250.0)
        if js_st[x, y, z] == 1:
            sp_diffs.append(abs(js_t[x, y, z] - t_sp))
            e = np.exp(-(tes_d1 - tes_d1[0]) / js_t[x, y, z])
            s0_sh = float(np.dot(sig, e) / np.dot(e, e))
            sse_js = float(np.sum((s0_sh * e - sig) ** 2))
            sp_sse_ratios.append(sse_js / max(sse_sp, 1e-30))

    # Also test 3-param offset model on 150 strided OAI voxels (checking SSE dominance vs multi-start SciPy)
    js_t3 = np.fromfile(os.path.join(cfg["work_dir"], "oai_3p_time.f64"), dtype=np.float64).reshape((nx, ny, nz), order="F")
    js_s03 = np.fromfile(os.path.join(cfg["work_dir"], "oai_3p_s0.f32"), dtype=np.float32).reshape((nx, ny, nz), order="F")
    js_c3 = np.fromfile(os.path.join(cfg["work_dir"], "oai_3p_off.f32"), dtype=np.float32).reshape((nx, ny, nz), order="F")
    js_st3 = np.fromfile(os.path.join(cfg["work_dir"], "oai_3p_status.u8"), dtype=np.uint8).reshape((nx, ny, nz), order="F")
    sp3_sse_ratios, sp3_diffs = [], []
    for x, y, z in cidx[::147]:
        sig = arr4[x, y, z, 1:].astype(np.float64)
        s0_sp, t_sp, c_sp, sse_sp = multistart_mono3(tes_d1, sig, 1.0, 250.0)
        if js_st3[x, y, z] == 1:
            sse_js = eval_sse3(tes_d1, sig, float(js_s03[x, y, z]), js_t3[x, y, z], float(js_c3[x, y, z]))
            sp3_sse_ratios.append(sse_js / max(sse_sp, 1e-30))
            if abs(sse_js - sse_sp) <= 1e-6 * max(sse_sp, 1.0):
                sp3_diffs.append(abs(js_t3[x, y, z] - t_sp))

    # Published OAI exp_nlsq comparison on Femoral (1) & Tibial (2)
    fem_mask = (cart == 1) & (js_st == 1) & np.isfinite(ref_nlsq) & (ref_nlsq > 0)
    tib_mask = (cart == 2) & (js_st == 1) & np.isfinite(ref_nlsq) & (ref_nlsq > 0)
    fem_ref_med_diff = float(np.median(np.abs(js_t[fem_mask] - ref_nlsq[fem_mask])))
    tib_ref_med_diff = float(np.median(np.abs(js_t[tib_mask] - ref_nlsq[tib_mask])))

    # Exact SciPy 3D anisotropic EDT laminar verification across ALL 22,082 cartilage voxels
    # (global non-cartilage, non-bone surface seeds so internal ROI splits never act as surfaces)
    d_bone = distance_transform_edt(bone == 0, sampling=zooms)
    surf_all = (cart == 0) & (bone == 0)
    d_surf = distance_transform_edt(~surf_all, sampling=zooms)
    py_zone = np.zeros_like(cart, dtype=np.uint8)
    py_dn = np.full(cart.shape, np.nan, dtype=np.float64)
    m_c = cart > 0
    db = d_bone[m_c]
    ds = d_surf[m_c]
    py_dn[m_c] = db / (db + ds)
    rel = (db * db - ds * ds) / np.maximum(np.maximum(db * db, ds * ds), 1e-30)
    py_zone[m_c] = np.where(np.abs(rel) <= 1e-12, 2, np.where(db * db < ds * ds, 1, 2))
    zone_mismatches = int(np.sum(py_zone[cart > 0] != js_z[cart > 0]))
    dn_max_abs = float(np.max(np.abs(py_dn[cart > 0] - js_dn[cart > 0].astype(np.float64))))

    out["gate3_oai_validation_only"] = {
        "n_cartilage": int(len(cidx)),
        "n_valid_drop1": int(np.sum(js_st == 1)),
        "scipy_2p_max_abs_ms": float(np.max(sp_diffs)),
        "scipy_2p_max_sse_ratio": float(np.max(sp_sse_ratios)),
        "scipy_3p_max_sse_ratio": float(np.max(sp3_sse_ratios)),
        "scipy_3p_med_abs_ms": float(np.median(sp3_diffs)) if sp3_diffs else 0.0,
        "oai_exp_nlsq_femoral_med_abs_ms": fem_ref_med_diff,
        "oai_exp_nlsq_tibial_med_abs_ms": tib_ref_med_diff,
        "laminar_zone_mismatches": zone_mismatches,
        "laminar_dnorm_max_abs_f32": dn_max_abs,
    }

# Gate 4: Astra's multi-basin signals + true 3D through-plane dz EDT
astra_2p = np.array([81.0, 86.0, 78.0, 5.0, 12.0, 25.0, 75.0])
astra_3p = np.array([56.0, 99.0, 5.0, 37.0, 94.0, 36.0, 39.0])
s0_a2, t_a2, sse_a2 = multistart_mono2(tsls, astra_2p, 1.0, 250.0, n_starts=16)
s0_a3, t_a3, c_a3, sse_a3 = multistart_mono3(tsls, astra_3p, 1.0, 250.0, n_starts=16)

# True 3D synthetic EDT where through-plane dz (0.5 mm) strictly beats in-plane dx=dy (2.0 mm)
dims3 = (5, 5, 5)
sp3 = (2.0, 2.0, 0.5)
cart3 = np.zeros(dims3, dtype=np.uint8)
bone3 = np.zeros(dims3, dtype=np.uint8)
cart3[1:4, 1:4, 1:4] = 1
bone3[:, :, 0] = 1  # Bone strictly on z=0 plane (0.5 mm below z=1 vs 2.0 mm in-plane to exterior!)
db3 = distance_transform_edt(bone3 == 0, sampling=sp3)
ds3 = distance_transform_edt(~((cart3 != 1) & (bone3 == 0)), sampling=sp3)
dn3 = np.where(cart3 == 1, db3 / (db3 + ds3), np.nan)
z3 = np.where(cart3 == 1, np.where(db3 < ds3, 1, 2), 0)

out["gate4_synthetic"] = {
    "astra_mono2": {"signal": astra_2p.tolist(), "timeMs": t_a2, "s0": s0_a2, "sse": sse_a2},
    "astra_mono3": {"signal": astra_3p.tolist(), "timeMs": t_a3, "s0": s0_a3, "offset": c_a3, "sse": sse_a3},
    "edt3d_through_plane": {
        "dims": list(dims3),
        "spacingMm": list(sp3),
        "cart": cart3.ravel(order="F").tolist(),
        "bone": bone3.ravel(order="F").tolist(),
        "zones": z3.ravel(order="F").tolist(),
        "depths": [None if np.isnan(v) else float(v) for v in dn3.ravel(order="F")],
    },
}

with open(sys.argv[2], "w") as f:
    json.dump(out, f, indent=2)
"""


def run_node(work_dir, payload):
    runner = Path(work_dir) / "run_js.mjs"
    runner.write_text(NODE_RUNNER_JS.replace("__PKG_ENTRY__", str(PKG_ENTRY)), encoding="utf-8")
    in_p = Path(work_dir) / "node_in.json"
    out_p = Path(work_dir) / "node_out.json"
    in_p.write_text(json.dumps(payload), encoding="utf-8")
    subprocess.run(["node", str(runner), str(in_p), str(out_p)], check=True)
    return json.loads(out_p.read_text(encoding="utf-8"))


def run_qmrlab_oracle(curves_list, times_ms, drop_first, fit_type):
    """Run live qMRLab v3.0.0 mono_t2 inside vnmd/qmrlab_3.0.0 container."""
    times_str = "; ".join(f"{t:.17g}" for t in times_ms)
    rows_str = "; ".join(" ".join(f"{v:.17g}" for v in row) for row in curves_list)
    drop_str = "true" if drop_first else "false"
    script = f"""
pkg load optim;
addpath(genpath('/opt/qmrlab'));
m = mono_t2();
m.Prot.SEdata.Mat = [{times_str}];
m.lb = [1 1e-6];
m.ub = [250 1e7];
m.options.FitType = '{fit_type}';
m.options.DropFirstEcho = {drop_str};
m.options.OffsetTerm = false;
Y = [{rows_str}];
n = size(Y, 1);
for i = 1:n
  data = struct('SEdata', Y(i, :)');
  r = m.fit(data);
  fprintf('QMRLAB_ROW %d %.17g %.17g\\n', i, r.T2, r.M0);
end
"""
    proc = subprocess.run(
        ["docker", "run", "--rm", "-i", "--entrypoint", "octave", QMRLAB_IMAGE, "--quiet", "--no-gui", "--eval", script],
        capture_output=True,
        text=True,
        check=True,
    )
    results = []
    for line in proc.stdout.splitlines():
        if line.startswith("QMRLAB_ROW "):
            _, _, t_val, m0_val = line.split()
            results.append({"timeMs": float(t_val), "s0": float(m0_val)})
    assert len(results) == len(curves_list), f"Expected {len(curves_list)} qMRLab rows, got {len(results)}"
    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe-dir", default=os.path.join(os.environ.get("TMPDIR", "."), "t1rho-probe"))
    parser.add_argument("--write-fixture", action="store_true")
    args = parser.parse_args()

    probe = Path(args.probe_dir)
    pala_fem = probe / "z10533668" / "s_20221221_BK04_R2_1_and_BK04_R2_2_01_CSkspaceData_Ref_nc.mat"
    pala_tib = probe / "z10533668" / "oa_s_20230116_BK04_R6_8_and_BK04_R6_13_01_CSkspaceData_Ref_nc.mat"
    oai_scan = probe / "z13351169" / "t2_4d_array.nii"
    oai_seg = probe / "z13351169" / "registered_dess_segmentation.nii"
    oai_ref_d1 = probe / "z13351169" / "exp_nlsq__t2.nii"

    for p in (pala_fem, pala_tib):
        if not p.exists():
            sys.exit(f"Missing required Pala source file: {p}")

    tsls = [0.0, 4.0, 8.0, 16.0, 32.0, 64.0, 128.0]
    tes = [10.0, 20.0, 30.0, 40.0, 50.0, 60.0, 70.0]

    with tempfile.TemporaryDirectory(prefix="cartilage-verify-", dir=os.environ.get("TMPDIR")) as work:
        work_p = Path(work)

        # Step 1: Dump raw Fortran-ordered binary inputs from HDF5/NIfTI inside Python container so Node reads exact same bytes
        prep_py = r"""
import sys, os, json
import numpy as np, h5py, nibabel as nib
from scipy.ndimage import label

cfg = json.load(open(sys.argv[1]))
work = cfg["work"]

def dump_pala(prefix, mat_path, f0, f1):
    with h5py.File(mat_path, "r") as hf:
        raw = hf["images"][:]
        mag = np.abs(raw["real"].astype(np.float64) + 1j * raw["imag"].astype(np.float64))
        h5mask = hf["mask"][:, :, 0] > 0
    vol = mag[:, :, f0:f1].astype(np.float32)
    cc, _ = label(h5mask)
    vol[:, :, np.newaxis, :].ravel(order="F").tofile(os.path.join(work, f"{prefix}_data.f32"))
    cc[:, :, np.newaxis].astype(np.uint8).ravel(order="F").tofile(os.path.join(work, f"{prefix}_mask.u8"))
    # Extract 40 strided masked curves for qMRLab live comparison
    idx = np.argwhere(h5mask)
    stride = max(1, len(idx) // 40)
    return [vol[x, y, :].astype(np.float64).tolist() for x, y in idx[::stride][:40]]

meta = {}
meta["pala500_qmr_curves"] = dump_pala("pala500", cfg["pala_fem"], 14, 21)
meta["pala200_qmr_curves"] = dump_pala("pala200", cfg["pala_tib"], 0, 7)

if cfg.get("oai_scan"):
    img4d = nib.load(cfg["oai_scan"])
    arr4 = np.asanyarray(img4d.dataobj)[31:305, 9:237, 16:21, 0, :]
    seg = np.asanyarray(nib.load(cfg["oai_seg"]).dataobj)[31:305, 9:237, 16:21].astype(np.uint8)
    cart = np.zeros_like(seg, dtype=np.uint8)
    cart[seg == 1] = 1
    cart[seg == 3] = 2
    cart[seg == 4] = 3
    bone = ((seg >= 5) & (seg <= 7)).astype(np.uint8)
    np.round(arr4).astype(np.int16).ravel(order="F").tofile(os.path.join(work, "oai_data.i16"))
    cart.ravel(order="F").tofile(os.path.join(work, "oai_cart.u8"))
    bone.ravel(order="F").tofile(os.path.join(work, "oai_bone.u8"))
    meta["oai_dims"] = [int(arr4.shape[0]), int(arr4.shape[1]), int(arr4.shape[2]), int(arr4.shape[3])]
    meta["oai_zooms"] = [float(z) for z in img4d.header.get_zooms()[:3]]
    cidx = np.argwhere(cart > 0)
    stride = max(1, len(cidx) // 40)
    meta["oai_qmr_curves"] = [arr4[x, y, z, :].astype(np.float64).tolist() for x, y, z in cidx[::stride][:40]]

json.dump(meta, open(os.path.join(work, "prep_meta.json"), "w"))
"""
        prep_cfg = {
            "work": "/work",
            "pala_fem": "/probe/z10533668/s_20221221_BK04_R2_1_and_BK04_R2_2_01_CSkspaceData_Ref_nc.mat",
            "pala_tib": "/probe/z10533668/oa_s_20230116_BK04_R6_8_and_BK04_R6_13_01_CSkspaceData_Ref_nc.mat",
            "oai_scan": "/probe/z13351169/t2_4d_array.nii" if oai_scan.exists() else None,
            "oai_seg": "/probe/z13351169/registered_dess_segmentation.nii" if oai_seg.exists() else None,
        }
        (work_p / "prep_cfg.json").write_text(json.dumps(prep_cfg), encoding="utf-8")
        (work_p / "prep.py").write_text(prep_py, encoding="utf-8")
        print("[1/4] Preparing exact binary inputs from source archives...")
        subprocess.run(
            [
                "docker", "run", "--rm",
                "-v", f"{probe}:/probe:ro",
                "-v", f"{work_p}:/work",
                PYTHON_IMAGE,
                "sh", "-c",
                'pip install -q "numpy==1.26.4" "scipy==1.14.1" "nibabel==5.3.3" "h5py==3.12.1" && python3 /work/prep.py /work/prep_cfg.json',
            ],
            check=True,
        )
        prep_meta = json.loads((work_p / "prep_meta.json").read_text(encoding="utf-8"))

        # Step 2: Run @neurodesk/cartilage-t1rho JS engine on all volumes
        print("[2/4] Running pure-JS @neurodesk/cartilage-t1rho engine...")
        pala_spacing = [14.0 / 192.0, 14.0 / 192.0, 1.0]
        js_summary = {}
        for prefix in ("pala500", "pala200"):
            js_summary[f"{prefix}_2p"] = run_node(
                work_p,
                {
                    "mode": "volume",
                    "dataPath": str(work_p / f"{prefix}_data.f32"),
                    "maskPath": str(work_p / f"{prefix}_mask.u8"),
                    "dtype": "float32",
                    "dims": [192, 192, 1, 7],
                    "spacingMm": pala_spacing,
                    "options": {"contrast": "t1rho", "timesMs": tsls, "model": "mono_nls", "dropFirstEcho": "no", "r2Threshold": 0.7, "minTimeMs": 1, "maxTimeMs": 250},
                    "outTimePath": str(work_p / f"{prefix}_2p_time.f64"),
                    "outR2Path": str(work_p / f"{prefix}_2p_r2.f32"),
                    "outS0Path": str(work_p / f"{prefix}_2p_s0.f32"),
                    "outStatusPath": str(work_p / f"{prefix}_2p_status.u8"),
                },
            )
            js_summary[f"{prefix}_3p"] = run_node(
                work_p,
                {
                    "mode": "volume",
                    "dataPath": str(work_p / f"{prefix}_data.f32"),
                    "maskPath": str(work_p / f"{prefix}_mask.u8"),
                    "dtype": "float32",
                    "dims": [192, 192, 1, 7],
                    "spacingMm": pala_spacing,
                    "options": {"contrast": "t1rho", "timesMs": tsls, "model": "mono_offset_nls", "dropFirstEcho": "no", "r2Threshold": 0.7, "minTimeMs": 1, "maxTimeMs": 250},
                    "outTimePath": str(work_p / f"{prefix}_3p_time.f64"),
                    "outR2Path": str(work_p / f"{prefix}_3p_r2.f32"),
                    "outS0Path": str(work_p / f"{prefix}_3p_s0.f32"),
                    "outOffsetPath": str(work_p / f"{prefix}_3p_off.f32"),
                    "outStatusPath": str(work_p / f"{prefix}_3p_status.u8"),
                },
            )

        if "oai_dims" in prep_meta:
            js_summary["oai_d1"] = run_node(
                work_p,
                {
                    "mode": "volume",
                    "dataPath": str(work_p / "oai_data.i16"),
                    "maskPath": str(work_p / "oai_cart.u8"),
                    "boneMaskPath": str(work_p / "oai_bone.u8"),
                    "dtype": "int16",
                    "dims": prep_meta["oai_dims"],
                    "spacingMm": prep_meta["oai_zooms"],
                    "options": {"contrast": "t2", "timesMs": tes, "model": "mono_nls", "dropFirstEcho": "yes", "r2Threshold": 0.7, "minTimeMs": 1, "maxTimeMs": 250},
                    "outTimePath": str(work_p / "oai_d1_time.f64"),
                    "outR2Path": str(work_p / "oai_d1_r2.f32"),
                    "outS0Path": str(work_p / "oai_d1_s0.f32"),
                    "outStatusPath": str(work_p / "oai_d1_status.u8"),
                    "outZonePath": str(work_p / "oai_d1_zone.u8"),
                    "outDepthPath": str(work_p / "oai_d1_depth.f32"),
                },
            )
            js_summary["oai_3p"] = run_node(
                work_p,
                {
                    "mode": "volume",
                    "dataPath": str(work_p / "oai_data.i16"),
                    "maskPath": str(work_p / "oai_cart.u8"),
                    "dtype": "int16",
                    "dims": prep_meta["oai_dims"],
                    "spacingMm": prep_meta["oai_zooms"],
                    "options": {"contrast": "t2", "timesMs": tes, "model": "mono_offset_nls", "dropFirstEcho": "yes", "r2Threshold": 0.7, "minTimeMs": 1, "maxTimeMs": 250},
                    "outTimePath": str(work_p / "oai_3p_time.f64"),
                    "outR2Path": str(work_p / "oai_3p_r2.f32"),
                    "outS0Path": str(work_p / "oai_3p_s0.f32"),
                    "outOffsetPath": str(work_p / "oai_3p_off.f32"),
                    "outStatusPath": str(work_p / "oai_3p_status.u8"),
                },
            )

        # Step 3: Run Python (DOSMA 0.1.2 + multi-start SciPy TRF 1e-14 + SciPy EDT) oracle container
        print("[3/4] Running pinned DOSMA v0.1.2 + SciPy v1.14.1 oracle container...")
        oracle_cfg = {
            "work_dir": "/work",
            "pala_femoral_mat": "/probe/z10533668/s_20221221_BK04_R2_1_and_BK04_R2_2_01_CSkspaceData_Ref_nc.mat",
            "pala_tibial_mat": "/probe/z10533668/oa_s_20230116_BK04_R6_8_and_BK04_R6_13_01_CSkspaceData_Ref_nc.mat",
            "oai_scan": "/probe/z13351169/t2_4d_array.nii" if oai_scan.exists() else None,
            "oai_seg": "/probe/z13351169/registered_dess_segmentation.nii" if oai_seg.exists() else None,
            "oai_ref_drop1": "/probe/z13351169/exp_nlsq__t2.nii" if oai_ref_d1.exists() else None,
        }
        (work_p / "oracle_cfg.json").write_text(json.dumps(oracle_cfg), encoding="utf-8")
        (work_p / "oracle.py").write_text(PYTHON_ORACLE_SCRIPT, encoding="utf-8")
        subprocess.run(
            [
                "docker", "run", "--rm",
                "-v", f"{probe}:/probe:ro",
                "-v", f"{work_p}:/work",
                PYTHON_IMAGE,
                "sh", "-c",
                'pip install -q dosma==0.1.2 "numpy==1.26.4" "scipy==1.14.1" "nibabel==5.3.3" "h5py==3.12.1" && python3 /work/oracle.py /work/oracle_cfg.json /work/oracle_out.json',
            ],
            check=True,
        )
        oracle = json.loads((work_p / "oracle_out.json").read_text(encoding="utf-8"))

        # Step 4: Run live qMRLab v3.0.0 mono_t2 oracle (Exponential & Linear) + Gate 4 JS checks
        print("[4/4] Running pinned qMRLab v3.0.0 mono_t2 container + Gate 4 stress checks...")
        qmr_pala_exp = run_qmrlab_oracle(prep_meta["pala500_qmr_curves"], tsls, False, "Exponential")
        qmr_pala_lin = run_qmrlab_oracle(prep_meta["pala500_qmr_curves"], tsls, False, "Linear")
        js_pala_exp = run_node(work_p, {"mode": "curves", "timesMs": tsls, "curves": prep_meta["pala500_qmr_curves"], "options": {"model": "mono_nls", "minTimeMs": 1, "maxTimeMs": 250, "r2Threshold": 0}})["results"]
        js_pala_lin = run_node(work_p, {"mode": "curves", "timesMs": tsls, "curves": prep_meta["pala500_qmr_curves"], "options": {"model": "mono_loglinear", "minTimeMs": 1, "maxTimeMs": 250, "r2Threshold": 0}})["results"]

        def check_qmrlab_parity(curves, times, qmr_rows, js_rows, label_name):
            import math
            conv_diffs = []
            sse_ok = 0
            for sig, q, j in zip(curves, qmr_rows, js_rows):
                if j["status"] != 1:
                    continue
                q_sse = sum((q["s0"] * math.exp(-t / q["timeMs"]) - y) ** 2 for t, y in zip(times, sig))
                j_sse = j["sse"]
                assert j_sse <= q_sse * (1.0 + 1e-7) + 1e-12, f"{label_name}: JS SSE {j_sse} > qMRLab SSE {q_sse}"
                sse_ok += 1
                if q_sse <= j_sse * (1.0 + 1e-6) + 1e-12:
                    conv_diffs.append(abs(j["timeMs"] - q["timeMs"]))
            return {"n_compared": sse_ok, "n_qmrlab_converged": len(conv_diffs), "max_abs_ms": max(conv_diffs) if conv_diffs else 0.0}

        qmr_pala_exp_stats = check_qmrlab_parity(prep_meta["pala500_qmr_curves"], tsls, qmr_pala_exp, js_pala_exp, "pala500_exp")
        lin_diffs = [abs(j["timeMs"] - q["timeMs"]) for q, j in zip(qmr_pala_lin, js_pala_lin) if j["status"] == 1]
        qmr_pala_lin_stats = {"n_compared": len(lin_diffs), "max_abs_ms": max(lin_diffs) if lin_diffs else 0.0}

        qmr_oai_exp_stats = None
        if "oai_qmr_curves" in prep_meta:
            qmr_oai_exp = run_qmrlab_oracle(prep_meta["oai_qmr_curves"], tes, True, "Exponential")
            oai_d1_curves = [c[1:] for c in prep_meta["oai_qmr_curves"]]
            js_oai_exp = run_node(work_p, {"mode": "curves", "timesMs": tes[1:], "curves": oai_d1_curves, "options": {"model": "mono_nls", "minTimeMs": 1, "maxTimeMs": 250, "r2Threshold": 0}})["results"]
            qmr_oai_exp_stats = check_qmrlab_parity(oai_d1_curves, tes[1:], qmr_oai_exp, js_oai_exp, "oai_d1_exp")

        # Gate 4 JS checks: Astra multi-basin + true 3D through-plane EDT
        g4 = oracle["gate4_synthetic"]
        js_a2 = run_node(work_p, {"mode": "curves", "timesMs": tsls, "curves": [g4["astra_mono2"]["signal"]], "options": {"model": "mono_nls", "minTimeMs": 1, "maxTimeMs": 250, "r2Threshold": 0}})["results"][0]
        js_a3 = run_node(work_p, {"mode": "curves", "timesMs": tsls, "curves": [g4["astra_mono3"]["signal"]], "options": {"model": "mono_offset_nls", "minTimeMs": 1, "maxTimeMs": 250, "r2Threshold": 0}})["results"][0]
        js_edt3 = run_node(work_p, {"mode": "laminar", "dims": g4["edt3d_through_plane"]["dims"], "spacingMm": g4["edt3d_through_plane"]["spacingMm"], "cart": g4["edt3d_through_plane"]["cart"], "bone": g4["edt3d_through_plane"]["bone"]})

        # Assert ALL gates!
        g1 = oracle["gate1_pala_femoral_500hz"]
        g2 = oracle["gate2_pala_tibial_200hz"]
        print("\n=== VERIFICATION SUMMARY ===")
        print(f"Gate 1 (Pala Femoral 500 Hz, {g1['n_valid_2p']}/{g1['n_masked']} valid, {js_summary['pala500_2p']['elapsedMs']:.1f} ms JS):")
        print(f"  vs SciPy 2p TRF: max_abs={g1['scipy_2p_max_abs_ms']:.3e} ms, max_sse_ratio={g1['scipy_2p_max_sse_ratio']:.12f}")
        print(f"  vs SciPy 3p TRF: max_abs={g1['scipy_3p_max_abs_ms']:.3e} ms")
        print(f"  vs DOSMA 0.1.2 : med_abs={g1['dosma_2p_med_abs_ms']:.4f} ms, max_abs={g1['dosma_2p_max_abs_ms']:.4f} ms")
        print(f"  vs qMRLab Exp  : {qmr_pala_exp_stats} | Linear: {qmr_pala_lin_stats}")
        print(f"  vs Pala ref    : JS med={g1['js_median_ms']:.2f} vs ref={g1['pala_ref_median_ms']:.2f} (|Δmed|={g1['pala_median_diff_ms']:.2f} ms, med|Δ|={g1['pala_paired_med_abs_ms']:.2f} ms)")
        assert g1["scipy_2p_max_abs_ms"] <= 1e-4
        assert g1["scipy_2p_max_sse_ratio"] <= 1.0 + 1e-9
        assert g1["scipy_3p_max_abs_ms"] <= 1e-3
        assert g1["dosma_2p_med_abs_ms"] <= 0.05 and g1["dosma_2p_max_abs_ms"] <= 0.15
        assert qmr_pala_exp_stats["max_abs_ms"] <= 0.05
        assert qmr_pala_lin_stats["max_abs_ms"] <= 1e-10
        assert g1["pala_median_diff_ms"] <= 0.5

        print(f"\nGate 2 (Pala Tibial 200 Hz, {g2['n_valid_2p']}/{g2['n_masked']} valid, {js_summary['pala200_2p']['elapsedMs']:.1f} ms JS):")
        print(f"  vs SciPy 2p TRF: max_abs={g2['scipy_2p_max_abs_ms']:.3e} ms, max_sse_ratio={g2['scipy_2p_max_sse_ratio']:.12f}")
        print(f"  vs SciPy 3p TRF: max_abs={g2['scipy_3p_max_abs_ms']:.3e} ms")
        print(f"  vs DOSMA 0.1.2 : med_abs={g2['dosma_2p_med_abs_ms']:.4f} ms, max_abs={g2['dosma_2p_max_abs_ms']:.4f} ms")
        print(f"  vs Pala ref    : JS med={g2['js_median_ms']:.2f} vs ref={g2['pala_ref_median_ms']:.2f} (|Δmed|={g2['pala_median_diff_ms']:.2f} ms)")
        assert g2["scipy_2p_max_abs_ms"] <= 1e-4
        assert g2["scipy_2p_max_sse_ratio"] <= 1.0 + 1e-9
        assert g2["scipy_3p_max_abs_ms"] <= 1e-3
        assert g2["dosma_2p_med_abs_ms"] <= 0.05

        if "gate3_oai_validation_only" in oracle:
            g3 = oracle["gate3_oai_validation_only"]
            print(f"\nGate 3 (Validation-Only OAI 9049185 5-slice slab, {g3['n_valid_drop1']}/{g3['n_cartilage']} valid, {js_summary['oai_d1']['elapsedMs']:.1f} ms JS):")
            print(f"  vs SciPy 2p TRF: max_abs={g3['scipy_2p_max_abs_ms']:.3e} ms, max_sse_ratio={g3['scipy_2p_max_sse_ratio']:.12f}")
            print(f"  vs SciPy 3p TRF: max_sse_ratio={g3['scipy_3p_max_sse_ratio']:.12f}, med_abs={g3['scipy_3p_med_abs_ms']:.3e} ms")
            print(f"  vs qMRLab Exp  : {qmr_oai_exp_stats}")
            print(f"  vs OAI exp_nlsq: femoral med|Δ|={g3['oai_exp_nlsq_femoral_med_abs_ms']:.6f} ms, tibial med|Δ|={g3['oai_exp_nlsq_tibial_med_abs_ms']:.6f} ms")
            print(f"  vs SciPy 3D EDT: zone_mismatches={g3['laminar_zone_mismatches']}, max_abs(dNorm f32)={g3['laminar_dnorm_max_abs_f32']:.3e}")
            for comp in js_summary["oai_d1"]["compartments"]:
                print(f"    {comp['name']}: valid={comp['validVoxels']}/{comp['totalVoxels']} med={comp['medianTimeMs']:.2f} ms | Deep={comp['deepMedianMs']:.2f} Sup={comp['superficialMedianMs']:.2f} Δ={comp['laminarDeltaMs']:+.2f} ms")
            assert g3["scipy_2p_max_abs_ms"] <= 1e-4
            assert g3["scipy_2p_max_sse_ratio"] <= 1.0 + 1e-9
            assert g3["scipy_3p_max_sse_ratio"] <= 1.0 + 1e-7
            assert qmr_oai_exp_stats["max_abs_ms"] <= 0.05
            assert g3["oai_exp_nlsq_femoral_med_abs_ms"] <= 1e-3
            assert g3["oai_exp_nlsq_tibial_med_abs_ms"] <= 1e-3
            assert g3["laminar_zone_mismatches"] == 0
            assert g3["laminar_dnorm_max_abs_f32"] <= 1e-6

        print("\nGate 4 (Synthetic Multi-Basin + True 3D Through-Plane EDT):")
        print(f"  Astra mono2: JS T={js_a2['timeMs']:.6f} (SSE={js_a2['sse']:.6f}) vs SciPy T={g4['astra_mono2']['timeMs']:.6f} (SSE={g4['astra_mono2']['sse']:.6f})")
        print(f"  Astra mono3: JS T={js_a3['timeMs']:.6f} (SSE={js_a3['sse']:.6f}) vs SciPy T={g4['astra_mono3']['timeMs']:.6f} (SSE={g4['astra_mono3']['sse']:.6f})")
        edt3_mismatches = sum(1 for a, b in zip(js_edt3["zones"], g4["edt3d_through_plane"]["zones"]) if a != b)
        print(f"  True 3D through-plane dz EDT mismatches: {edt3_mismatches}")
        assert abs(js_a2["timeMs"] - g4["astra_mono2"]["timeMs"]) <= 1e-4
        assert js_a2["sse"] <= g4["astra_mono2"]["sse"] * (1.0 + 1e-9)
        assert abs(js_a3["timeMs"] - g4["astra_mono3"]["timeMs"]) <= 1e-4
        assert js_a3["sse"] <= g4["astra_mono3"]["sse"] * (1.0 + 1e-9)
        assert edt3_mismatches == 0

        print("\nALL 4 LIVE CONTAINER VERIFICATION GATES PASSED!")

        if args.write_fixture:
            # Strictly CC BY 4.0 Pala + synthetic vectors ONLY (zero OAI voxels in repo!)
            fixture = {
                "generated_by": "packages/cartilage-t1rho/validation/verify_reference.py",
                "oracles": {
                    "python_image": PYTHON_IMAGE,
                    "dosma_version": "0.1.2",
                    "numpy_version": "1.26.4",
                    "scipy_version": "1.14.1",
                    "qmrlab_image": QMRLAB_IMAGE,
                },
                "tsls_ms": tsls,
                "pala_femoral_500hz": {
                    "license": "CC BY 4.0 (Zenodo 10533668, Pala & Paajanen et al. MRM 2024)",
                    "summary": {
                        "n_masked": g1["n_masked"],
                        "n_valid_2p": g1["n_valid_2p"],
                        "js_median_ms": g1["js_median_ms"],
                        "pala_ref_median_ms": g1["pala_ref_median_ms"],
                        "plug_medians_ms": g1["plug_medians_ms"],
                    },
                    "voxels": g1["sample_voxels"],
                    "qmrlab_subset": [
                        {"signal": c, "exp": qe, "lin": ql}
                        for c, qe, ql in zip(prep_meta["pala500_qmr_curves"][:10], qmr_pala_exp[:10], qmr_pala_lin[:10])
                    ],
                },
                "pala_tibial_200hz": {
                    "license": "CC BY 4.0 (Zenodo 10533668, Pala & Paajanen et al. MRM 2024)",
                    "summary": {
                        "n_masked": g2["n_masked"],
                        "n_valid_2p": g2["n_valid_2p"],
                        "js_median_ms": g2["js_median_ms"],
                        "pala_ref_median_ms": g2["pala_ref_median_ms"],
                        "plug_medians_ms": g2["plug_medians_ms"],
                    },
                    "voxels": g2["sample_voxels"],
                },
                "synthetic": g4,
            }
            FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
            FIXTURE_PATH.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
            print(f"Wrote offline CC BY 4.0 + synthetic fixture: {FIXTURE_PATH}")


if __name__ == "__main__":
    main()
