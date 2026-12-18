#!/usr/bin/env python3
"""Live dual-container reference oracle verification for @neurodesk/cest-mri.

Verifies the pure-JS CEST-MRI engine against two independent pinned container oracles:
  1. Pinned Python (python@sha256:5b5fe805...) with pinned csaps==1.3.3 & scipy==1.18.1
     - Gate 1: Reinsch cubic smoothing spline parity (uniform, non-uniform, n=4, p in [0.8..1.0],
       off-knot queries, natural endpoint curvature)
     - Gate 2: Real CC BY 4.0 Example 1 (MAGMA_2025 3T 5-vial phantom, 28,178 voxels) —
       csaps B0, MTRasym(3.5 ppm), MTRrex(3.5 ppm), Z(3.5 ppm) + 1-pool water Lorentzian B0
     - Gate 3: Real CC BY 4.0 Example 2 (11.7T mouse GBM, 1,072 brain voxels) —
       split cleanly by external B0mapZ4 vs self-referenced smoothing_spline, plus cross-check
       against published Science Advances pwr4_brainMTRmap@35ppm_MTRdata.mat (if zip supplied)
     - Gate 4: 3-pool & 4-pool multi-pool Lorentzian fitting (joint B0, fixed external B0,
       fixed B0=0) vs scipy.optimize.least_squares(..., method="trf", ftol=xtol=gtol=1e-14)
  2. Pinned GNU Octave 8.4 (vnmd/qmrlab_3.0.0@sha256:72b64db7...) + cest-sources/CEST_EVAL (c2015837)
     - Gate 5: Direct headless execution of CEST_EVAL lorentzfit4pool.m and fitmodelfunc_ANA.m
       (avoiding waitbar in get_FIT_LABREF.m) with an explicit 10-parameter relative-center
       wrapper inside Octave optim 1.6.2 lsqcurvefit.

Writes frozen offline oracle fixture (synthetic + CC BY 4.0 metrics only, no GPL or unlicensed
data) to packages/cest-mri/test/fixtures/cest-oracle-reference.json when --write-fixture is set.
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import os
import subprocess
import tempfile
import zipfile
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.io import loadmat

PYTHON_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
OCTAVE_IMAGE = "vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a"
CEST_EVAL_COMMIT = "c20158374a5c36a4721fa0024374749d9ecc9b64"
HF_COMMIT = "8dbb19472c2f55025d0c8f6e83e6afa56de14b8e"
HF_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/cest-mri/examples"

MAGMA_OFFSETS = [-300.0] + [round(-4.0 + 0.25 * i, 4) for i in range(33)]
GBM_OFFSETS = [
    40.0, 4.0, -4.0, 3.8, -3.8, 3.6, -3.6, 3.4, -3.4, 3.2, -3.2, 3.0, -3.0,
    2.8, -2.8, 2.6, -2.6, 2.4, -2.4, 2.2, -2.2, 2.0, -2.0, 1.8, -1.8, 1.6, -1.6,
    1.4, -1.4, 1.2, -1.2, 1.0, -1.0, 0.8, -0.8, 0.6, -0.6, 0.4, -0.4, 0.2, -0.2, 0.0,
]

WIDE_4POOL_SAT = [
    -100.0, -50.0, -30.0, -20.0, -12.0, -8.0, -6.0, -5.0, -4.5, -4.0, -3.5, -3.0, -2.5,
    -2.0, -1.5, -1.0, -0.5, -0.25, 0.0, 0.25, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0,
    4.5, 5.0, 6.0, 8.0, 12.0, 20.0, 30.0, 50.0, 100.0,
]
WIDE_3POOL_SAT = [
    -10.0, -8.0, -6.0, -5.0, -4.5, -4.0, -3.5, -3.0, -2.5, -2.0, -1.5, -1.0, -0.5,
    -0.25, 0.0, 0.25, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 6.0, 8.0, 10.0,
]


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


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


def run_python_oracle(work_dir: Path, payload: dict) -> dict:
    in_path = work_dir / "py_in.json"
    out_path = work_dir / "py_out.json"
    in_path.write_text(json.dumps(payload), encoding="utf-8")

    py_script = r'''
import json, sys, gzip
import numpy as np
from csaps import csaps
from scipy.optimize import least_squares

with open(sys.argv[1]) as f:
    cfg = json.load(f)

out = {}

# --- Gate 1: csaps spline kernel on uniform, non-uniform, and n=4 grids ---
g1 = {}
for case in cfg["splineCases"]:
    x = np.array(case["x"], dtype=np.float64)
    y = np.array(case["y"], dtype=np.float64)
    xq = np.array(case["xq"], dtype=np.float64)
    res_p = {}
    for p in case["ps"]:
        sp = csaps(x, y, smooth=float(p))
        res_p[f"{float(p):.3f}"] = sp(xq).tolist()
    g1[case["name"]] = res_p
out["gate1"] = g1

# Helper for exact integer-indexed search matching JS
def analyze_asymmetry_py(vol_4d, offsets_all, m0_min, p_smooth, target_ppm, b0_method, b0_range, mask_pct, ext_b0=None, mask=None):
    # vol_4d: (nt, nVoxels) float64
    offsets = np.array(offsets_all, dtype=np.float64)
    m0_idx = np.where(np.abs(offsets) >= m0_min)[0]
    sat_idx = np.where(np.abs(offsets) < m0_min)[0]
    order = np.argsort(offsets[sat_idx], kind="mergesort")
    sat_idx = sat_idx[order]
    w = offsets[sat_idx]
    m0 = np.mean(vol_4d[m0_idx, :], axis=0)
    finite_pos = np.isfinite(m0) & (m0 > 0)
    max_m0 = float(np.max(m0[finite_pos]))
    if mask is not None:
        sel = (mask > 0) & finite_pos
    else:
        sel = finite_pos & (m0 >= (mask_pct / 100.0) * max_m0)

    n_vox = vol_4d.shape[1]
    b0_out = np.zeros(n_vox, dtype=np.float32)
    asym_out = np.zeros(n_vox, dtype=np.float32)
    rex_out = np.zeros(n_vox, dtype=np.float32)
    z_out = np.zeros(n_vox, dtype=np.float32)
    valid_mask = np.zeros(n_vox, dtype=bool)
    rex_mask = np.zeros(n_vox, dtype=bool)

    min_w, max_w = float(w[0]), float(w[-1])
    grid_lo = max(-b0_range, min_w)
    grid_hi = min(b0_range, max_w)
    n_steps = int(round((grid_hi - grid_lo) / 0.005))
    w_grid = np.array([grid_hi if k == n_steps else grid_lo + k * 0.005 for k in range(n_steps + 1)], dtype=np.float64)

    for v in np.where(sel)[0]:
        s = vol_4d[sat_idx, v]
        if not np.all(np.isfinite(s)):
            continue
        z = s / m0[v]
        sp = csaps(w, z, smooth=float(p_smooth))
        if b0_method == "smoothing_spline":
            vals = sp(w_grid)
            best_v = float(np.min(vals))
            cands = np.where(vals <= best_v + 1e-15)[0]
            best_i = cands[np.argmin(np.abs(w_grid[cands]))]
            shift = float(w_grid[best_i])
        elif b0_method == "external":
            shift = float(ext_b0[v])
        else:
            shift = 0.0
        if not np.isfinite(shift):
            continue
        w_pos = target_ppm + shift
        w_neg = -target_ppm + shift
        if w_neg < min_w - 1e-9 or w_pos > max_w + 1e-9 or w_pos < min_w - 1e-9 or w_neg > max_w + 1e-9:
            continue
        zp = float(sp(w_pos))
        zn = float(sp(w_neg))
        b0_out[v] = np.float32(shift)
        asym_out[v] = np.float32(100.0 * (zn - zp))
        z_out[v] = np.float32(zp)
        valid_mask[v] = True
        if zp >= 0.02 and zn >= 0.02:
            rex_out[v] = np.float32(100.0 * (1.0 / zp - 1.0 / zn))
            rex_mask[v] = True
    return b0_out, asym_out, rex_out, z_out, valid_mask, rex_mask

# --- Gate 2: MAGMA 2025 real 3T phantom ---
m_data = np.fromfile(cfg["magmaBin"], dtype=np.float32).reshape(cfg["magmaNt"], cfg["magmaNVox"]).astype(np.float64)
b0_m, asym_m, rex_m, z_m, val_m, rxv_m = analyze_asymmetry_py(
    m_data, cfg["magmaOffsets"], 200.0, 0.95, 3.5, "smoothing_spline", 1.0, 20.0
)
b0_m.tofile(cfg["pyMagmaB0"])
asym_m.tofile(cfg["pyMagmaAsym"])
rex_m.tofile(cfg["pyMagmaRex"])
z_m.tofile(cfg["pyMagmaZ"])
val_m.astype(np.uint8).tofile(cfg["pyMagmaValid"])
rxv_m.astype(np.uint8).tofile(cfg["pyMagmaRexValid"])

# Also 1-pool water Lorentzian B0 on sampled MAGMA phantom voxels
w_sat_m = np.array(cfg["magmaOffsets"][1:], dtype=np.float64)
m0_m = m_data[0, :]
water_b0_ref = []
for v in cfg["waterSampleVoxels"]:
    z = m_data[1:, v] / m0_m[v]
    w_min = w_sat_m[int(np.argmin(z))]
    sel = np.abs(w_sat_m - w_min) <= 1.5 + 1e-9
    ws, zs = w_sat_m[sel], z[sel]
    lb = [0.1, 0.02, 0.1, max(-1.0, float(ws[0]))]
    ub = [1.2, 1.2, 10.0, min(1.0, float(ws[-1]))]
    p0 = [min(1.15, max(0.15, float(np.max(zs)))), min(1.1, max(0.05, float(np.max(zs) - np.min(zs)))), 1.0, min(ub[3], max(lb[3], float(w_min)))]
    res = least_squares(lambda p: (p[0] - p[1] * (0.25 * p[2]**2) / (0.25 * p[2]**2 + (ws - p[3])**2)) - zs,
                        p0, bounds=(lb, ub), method="trf", ftol=1e-14, xtol=1e-14, gtol=1e-14)
    water_b0_ref.append(float(res.x[3]))
out["gate2WaterB0"] = water_b0_ref

# --- Gate 3: Mouse GBM 11.7T (3a external B0mapZ4, 3b smoothing_spline p=0.99) ---
g_data = np.fromfile(cfg["gbmBin"], dtype=np.float32).reshape(cfg["gbmNt"], cfg["gbmNVox"]).astype(np.float64)
g_b0 = np.fromfile(cfg["gbmB0Bin"], dtype=np.float32).astype(np.float64)
g_mask = np.fromfile(cfg["gbmMaskBin"], dtype=np.uint8)

for tag, method in [("ext", "external"), ("spl", "smoothing_spline")]:
    b0_g, asym_g, rex_g, z_g, val_g, rxv_g = analyze_asymmetry_py(
        g_data, cfg["gbmOffsets"], 20.0, 0.99, 3.5, method, 1.0, 20.0, ext_b0=g_b0, mask=g_mask
    )
    b0_g.tofile(cfg[f"pyGbm_{tag}_B0"])
    asym_g.tofile(cfg[f"pyGbm_{tag}_Asym"])
    rex_g.tofile(cfg[f"pyGbm_{tag}_Rex"])
    val_g.astype(np.uint8).tofile(cfg[f"pyGbm_{tag}_Valid"])
    rxv_g.astype(np.uint8).tofile(cfg[f"pyGbm_{tag}_RexValid"])

# --- Gate 3d: Shipped Example 2 (11.7T Mouse Brain m2, auto 20% M0 mask + smoothing_spline p=0.99) ---
m2_data = np.fromfile(cfg["m2Bin"], dtype=np.float32).reshape(cfg["m2Nt"], cfg["m2NVox"]).astype(np.float64)
b0_m2, asym_m2, rex_m2, z_m2, val_m2, rxv_m2 = analyze_asymmetry_py(
    m2_data, cfg["gbmOffsets"], 20.0, 0.99, 3.5, "smoothing_spline", 1.0, 20.0
)
b0_m2.tofile(cfg["pyM2_B0"])
asym_m2.tofile(cfg["pyM2_Asym"])
rex_m2.tofile(cfg["pyM2_Rex"])
val_m2.astype(np.uint8).tofile(cfg["pyM2_Valid"])
rxv_m2.astype(np.uint8).tofile(cfg["pyM2_RexValid"])

# --- Gate 4: 3-pool & 4-pool multi-pool Lorentzian fitting via scipy.optimize.least_squares(trf) ---
def eval_mp(w, p, model):
    dw = w - p[3]
    L = lambda A, G, c: A * (0.25 * G * G) / (0.25 * G * G + (dw - c)**2)
    z = p[0] - L(p[1], p[2], 0.0) - L(p[4], p[5], 3.5) - L(p[6], p[7], -3.5)
    if model == "4pool":
        z = z - L(p[8], p[9], -2.5)
    return z

g4 = {}
for case in cfg["lorentzCases"]:
    w = np.array(case["w"], dtype=np.float64)
    z = np.array(case["z"], dtype=np.float64)
    model = case["model"]
    fixed_b0 = case.get("fixedB0")
    if model == "4pool":
        lb = [0.5, 0.05, 0.3, -1.0, 0.0, 0.4, 0.0, 1.0, 0.0, 15.0]
        ub = [1.05, 1.0, 10.0, 1.0, 0.3, 10.0, 0.3, 12.5, 0.5, 120.0]
        p0 = [min(1.05, max(0.5, float(np.max(z)))), min(1.0, max(0.05, float(np.max(z)-np.min(z)))), 2.3, float(case.get("initB0", 0.0)), 0.02, 2.0, 0.05, 4.0, 0.1, 60.0]
    else:
        lb = [0.5, 0.05, 0.3, -1.0, 0.0, 0.4, 0.0, 0.5]
        ub = [1.05, 1.0, 10.0, 1.0, 0.3, 8.0, 0.3, 10.0]
        p0 = [min(1.05, max(0.5, float(np.max(z)))), min(1.0, max(0.05, float(np.max(z)-np.min(z)))), 1.8, float(case.get("initB0", 0.0)), 0.02, 1.8, 0.04, 3.0]

    if fixed_b0 is not None:
        # Optimize reduced vector without index 3
        free = [i for i in range(len(p0)) if i != 3]
        def unpack(pf):
            full = np.empty(len(p0), dtype=np.float64)
            for k_i, idx in enumerate(free):
                full[idx] = pf[k_i]
            full[3] = float(fixed_b0)
            return full
        res = least_squares(
            lambda pf: eval_mp(w, unpack(pf), model) - z,
            [p0[i] for i in free],
            bounds=([lb[i] for i in free], [ub[i] for i in free]),
            method="trf", ftol=1e-14, xtol=1e-14, gtol=1e-14, max_nfev=2000,
        )
        p_opt = unpack(res.x)
    else:
        res = least_squares(
            lambda p: eval_mp(w, p, model) - z,
            p0, bounds=(lb, ub), method="trf", ftol=1e-14, xtol=1e-14, gtol=1e-14, max_nfev=2000,
        )
        p_opt = res.x
    pred = eval_mp(w, p_opt, model)
    rmse = float(np.sqrt(np.mean((pred - z) ** 2)))
    z_lab = float(eval_mp(np.array([p_opt[3] + 3.5]), p_opt, model)[0])
    z_ref = z_lab + float(p_opt[4])
    rex_amide = 100.0 * (1.0 / z_lab - 1.0 / z_ref)
    g4[case["name"]] = {
        "params": p_opt.tolist(),
        "rmse": rmse,
        "mtrRexAmidePct": rex_amide,
    }
out["gate4"] = g4

with open(sys.argv[2], "w") as f:
    json.dump(out, f)
'''
    script_path = work_dir / "py_oracle.py"
    script_path.write_text(py_script, encoding="utf-8")

    cmd = [
        "docker", "run", "--rm",
        "-v", f"{work_dir}:/work",
        PYTHON_IMAGE,
        "sh", "-c",
        "pip install -q --no-cache-dir numpy==2.5.5 scipy==1.18.1 csaps==1.3.3 && "
        "python3 /work/py_oracle.py /work/py_in.json /work/py_out.json",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"Python container oracle failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
    return json.loads(out_path.read_text(encoding="utf-8"))


def run_octave_cest_eval_oracle(work_dir: Path, cest_eval_dir: Path, case_w: list[float], case_z: list[float], p_true: list[float]) -> dict:
    # Write inputs as JSON-friendly plain text files
    np.array(case_w, dtype=np.float64).tofile(work_dir / "oct_w.f64")
    np.array(case_z, dtype=np.float64).tofile(work_dir / "oct_z.f64")
    np.array(p_true, dtype=np.float64).tofile(work_dir / "oct_ptrue.f64")

    oct_script = r'''
pkg load optim;
addpath('/cest_eval/levmar_fit', '/cest_eval/tools');

fid = fopen('/work/oct_w.f64', 'rb'); w = fread(fid, Inf, 'float64'); fclose(fid);
fid = fopen('/work/oct_z.f64', 'rb'); z = fread(fid, Inf, 'float64'); fclose(fid);
fid = fopen('/work/oct_ptrue.f64', 'rb'); pt = fread(fid, Inf, 'float64'); fclose(fid);

% Expand 10-parameter relative-center vector [Zi, Aw, Gw, dB0, Aa, Ga, An, Gn, Amt, Gmt]
% to CEST_EVAL lorentzfit4pool 13-parameter signature (Water, Amide, NOE, MT)
expand10to13 = @(q) [q(1), q(2), q(3), q(4), q(5), q(6), q(4)+3.5, q(7), q(8), q(4)-3.5, q(9), q(10), q(4)-2.5];

% 1. Forward model evaluation via CEST_EVAL lorentzfit4pool.m
z_fwd = lorentzfit4pool(expand10to13(pt), w, []);

% 2. Lab/ref MTR_Rex,amide via CEST_EVAL fitmodelfunc_ANA.m directly (no waitbar GUI!)
P.FIT.fitfunc = 'lorentzfit4pool';
[f_ana, ~, ~, ~, ~, ~, ~, ~, ~, g2_ana] = fitmodelfunc_ANA(expand10to13(pt), P);
w_amide = pt(4) + 3.5;
z_lab = f_ana(w_amide);
z_ref = g2_ana(w_amide);
mtr_rex_amide = 100.0 * (1.0 / z_lab - 1.0 / z_ref);

% 3. Adapted 10-parameter fit via Octave optim lsqcurvefit wrapping CEST_EVAL lorentzfit4pool
p0 = [0.99, 0.85, 2.3, 0.0, 0.02, 2.0, 0.05, 4.0, 0.10, 60.0];
lb = [0.5, 0.05, 0.3, -1.0, 0.0, 0.4, 0.0, 1.0, 0.0, 15.0];
ub = [1.05, 1.0, 10.0, 1.0, 0.3, 10.0, 0.3, 12.5, 0.5, 120.0];
opts = optimset('TolX', 1e-12, 'TolFun', 1e-12, 'MaxIter', 400);
[p_fit, resnorm] = lsqcurvefit(@(q, x) lorentzfit4pool(expand10to13(q), x, []), p0, w, z, lb, ub, opts);
rmse_fit = sqrt(resnorm / numel(w));

% Also evaluate fitmodelfunc_ANA at fitted parameters
[f_fit, ~, ~, ~, ~, ~, ~, ~, ~, g2_fit] = fitmodelfunc_ANA(expand10to13(p_fit), P);
z_lab_fit = f_fit(p_fit(4) + 3.5);
z_ref_fit = g2_fit(p_fit(4) + 3.5);
rex_fit = 100.0 * (1.0 / z_lab_fit - 1.0 / z_ref_fit);

fid = fopen('/work/oct_zfwd.f64', 'wb'); fwrite(fid, z_fwd, 'float64'); fclose(fid);
fid = fopen('/work/oct_pfit.f64', 'wb'); fwrite(fid, p_fit(:), 'float64'); fclose(fid);
fid = fopen('/work/oct_scalars.f64', 'wb'); fwrite(fid, [z_lab, z_ref, mtr_rex_amide, rmse_fit, rex_fit], 'float64'); fclose(fid);
'''
    cmd = [
        "docker", "run", "--rm", "-i",
        "-v", f"{work_dir}:/work",
        "-v", f"{cest_eval_dir}:/cest_eval:ro",
        "--entrypoint", "octave-cli",
        OCTAVE_IMAGE,
        "--no-init-file", "--no-gui", "--silent",
    ]
    proc = subprocess.run(cmd, input=oct_script, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"Octave CEST_EVAL container failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

    z_fwd = np.fromfile(work_dir / "oct_zfwd.f64", dtype=np.float64)
    p_fit = np.fromfile(work_dir / "oct_pfit.f64", dtype=np.float64)
    z_lab, z_ref, rex_true, rmse_fit, rex_fit = np.fromfile(work_dir / "oct_scalars.f64", dtype=np.float64)
    return {
        "zFwd": z_fwd.tolist(),
        "pFit": p_fit.tolist(),
        "zLabTrue": float(z_lab),
        "zRefTrue": float(z_ref),
        "mtrRexAmideTruePct": float(rex_true),
        "rmseFit": float(rmse_fit),
        "mtrRexAmideFitPct": float(rex_fit),
    }


def load_nifti_frame_major(path: Path) -> tuple[np.ndarray, list[int]]:
    img = nib.load(str(path))
    arr = np.asarray(img.get_fdata(dtype=np.float32), dtype=np.float32)
    shape = list(arr.shape)
    if arr.ndim == 4:
        # NIfTI C-order in JS readNiftiVolume is (x + nx*(y + ny*(z + nz*t))) = Fortran-order ravel!
        flat = arr.ravel(order="F")
        return flat.reshape(shape[3], shape[0] * shape[1] * shape[2]), shape
    return arr.ravel(order="F"), shape


def compare_arrays(name: str, a: np.ndarray, b: np.ndarray, mask: np.ndarray, max_tol: float, min_r: float = 0.999999) -> dict:
    va = a[mask].astype(np.float64)
    vb = b[mask].astype(np.float64)
    if len(va) == 0:
        raise AssertionError(f"{name} parity failed: empty comparison mask")
    if not (np.all(np.isfinite(va)) and np.all(np.isfinite(vb))):
        raise AssertionError(f"{name} parity failed: non-finite values detected in compared arrays")
    diff = np.abs(va - vb)
    max_abs = float(np.max(diff))
    med_abs = float(np.median(diff))
    r = float(np.corrcoef(va, vb)[0, 1]) if np.std(va) > 0 and np.std(vb) > 0 else 1.0
    print(f"  [{name}] n={len(va)} max_abs={max_abs:.3e} med_abs={med_abs:.3e} r={r:.7f} (gate <= {max_tol:.1e})")
    if not (np.isfinite(max_abs) and np.isfinite(r)) or max_abs > max_tol or r < min_r:
        raise AssertionError(f"{name} parity failed: max_abs={max_abs:.3e} > {max_tol:.1e} or r={r:.7f} < {min_r}")
    return {"n": int(len(va)), "maxAbs": max_abs, "medianAbs": med_abs, "r": r}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True, help="Directory with prepared example NIfTIs")
    parser.add_argument("--cest-eval-dir", type=Path, required=True, help="Local CEST_EVAL checkout at c2015837")
    parser.add_argument("--gbm-zip", type=Path, default=None, help="Optional Zenodo 21827753 zip for published MTR cross-check")
    parser.add_argument("--pulseq-cest-dir", type=Path, default=None, help="Optional local pulseq-cest-library for MultiPool_3T_001 check")
    parser.add_argument("--write-fixture", action="store_true")
    args = parser.parse_args()

    # Use world-writable scratch subdir under TMPDIR so container root/user can read/write cleanly
    tmp_root = Path(os.environ.get("TMPDIR", tempfile.gettempdir()))
    work_dir = Path(tempfile.mkdtemp(prefix="cest-verify-", dir=tmp_root))
    os.chmod(work_dir, 0o777)

    try:
        # Load real CC BY 4.0 datasets (unshipped 3T MAGMA_2025 benchmark + shipped 11.7T mouse m1 & m2)
        magma_mat, magma_shape = load_nifti_frame_major(args.data_dir / "magma2025_aptw_3t.nii.gz")
        gbm_mat, gbm_shape = load_nifti_frame_major(args.data_dir / "mouse_gbm_11p7t_cest.nii.gz")
        gbm_b0, _ = load_nifti_frame_major(args.data_dir / "mouse_gbm_11p7t_b0_ppm.nii.gz")
        gbm_mask_img = nib.load(str(args.data_dir / "mouse_gbm_11p7t_roi_mask.nii.gz"))
        gbm_mask = np.asarray(gbm_mask_img.dataobj, dtype=np.uint8).ravel(order="F")
        m2_mat, m2_shape = load_nifti_frame_major(args.data_dir / "mouse_gbm_11p7t_m2_cest.nii.gz")

        magma_bin = work_dir / "magma.f32"
        gbm_bin = work_dir / "gbm.f32"
        gbm_b0_bin = work_dir / "gbm_b0.f32"
        gbm_mask_bin = work_dir / "gbm_mask.u8"
        m2_bin = work_dir / "m2.f32"
        magma_mat.astype(np.float32).tofile(magma_bin)
        gbm_mat.astype(np.float32).tofile(gbm_bin)
        gbm_b0.astype(np.float32).tofile(gbm_b0_bin)
        gbm_mask.tofile(gbm_mask_bin)
        m2_mat.astype(np.float32).tofile(m2_bin)

        # Pick 50 deterministic interior phantom voxels for water-Lorentzian B0 parity
        m0_m = magma_mat[0, :]
        valid_m0_idx = np.where(m0_m >= 0.35 * np.max(m0_m))[0]
        step = max(1, len(valid_m0_idx) // 50)
        water_sample_voxels = [int(i) for i in valid_m0_idx[::step][:50]]

        # Build Gate 1 spline test cases
        rng = np.random.default_rng(12345)
        w_unif = np.linspace(-4.0, 4.0, 33)
        z_unif = 1.0 - 0.82 / (1.0 + ((w_unif - 0.14) / 0.65) ** 2) - 0.05 / (1.0 + ((w_unif - 3.64) / 0.8) ** 2) + rng.normal(0, 0.008, size=w_unif.shape)
        w_nonunif = np.array(WIDE_4POOL_SAT, dtype=np.float64)
        z_nonunif = 0.99 - 0.8 / (1.0 + ((w_nonunif - 0.1) / 0.8) ** 2) - 0.15 / (1.0 + ((w_nonunif + 2.4) / 25.0) ** 2)
        w_min4 = np.array([-3.0, -0.5, 0.8, 3.5], dtype=np.float64)
        z_min4 = np.array([0.92, 0.25, 0.48, 0.90], dtype=np.float64)

        spline_cases = [
            {"name": "uniform_33", "x": w_unif.tolist(), "y": z_unif.tolist(), "xq": np.linspace(-4.0, 4.0, 81).tolist(), "ps": [0.8, 0.95, 0.99, 0.997, 1.0]},
            {"name": "nonuniform_37", "x": w_nonunif.tolist(), "y": z_nonunif.tolist(), "xq": np.linspace(-10.0, 10.0, 81).tolist(), "ps": [0.95, 0.997, 1.0]},
            {"name": "minimal_4", "x": w_min4.tolist(), "y": z_min4.tolist(), "xq": [-3.0, -1.75, 0.0, 1.5, 3.5], "ps": [0.9, 1.0]},
        ]

        # Build Gate 4 synthetic multi-pool Lorentzian test cases
        def synth_mp(w, p, model):
            w = np.asarray(w, dtype=np.float64)
            dw = w - p[3]
            L = lambda A, G, c: A * (0.25 * G * G) / (0.25 * G * G + (dw - c) ** 2)
            z = p[0] - L(p[1], p[2], 0.0) - L(p[4], p[5], 3.5) - L(p[6], p[7], -3.5)
            if model == "4pool":
                z = z - L(p[8], p[9], -2.5)
            return z

        p4_true = [0.99, 0.82, 1.8, 0.14, 0.055, 1.5, 0.075, 3.2, 0.14, 48.0]
        z4_clean = synth_mp(WIDE_4POOL_SAT, p4_true, "4pool")
        z4_noisy = z4_clean + rng.normal(0, 0.004, size=len(WIDE_4POOL_SAT))
        p3_true = [0.97, 0.80, 1.5, -0.18, 0.06, 1.6, 0.08, 3.0]
        z3_clean = synth_mp(WIDE_3POOL_SAT, p3_true, "3pool")

        lorentz_cases = [
            {"name": "4pool_clean_joint", "model": "4pool", "w": WIDE_4POOL_SAT, "z": z4_clean.tolist(), "initB0": 0.05, "trueParams": p4_true},
            {"name": "4pool_noisy_joint", "model": "4pool", "w": WIDE_4POOL_SAT, "z": z4_noisy.tolist(), "initB0": 0.05},
            {"name": "4pool_fixed_ext_b0", "model": "4pool", "w": WIDE_4POOL_SAT, "z": z4_clean.tolist(), "fixedB0": -0.20},
            {"name": "4pool_fixed_none_b0", "model": "4pool", "w": WIDE_4POOL_SAT, "z": z4_clean.tolist(), "fixedB0": 0.0},
            {"name": "3pool_clean_joint", "model": "3pool", "w": WIDE_3POOL_SAT, "z": z3_clean.tolist(), "initB0": -0.05, "trueParams": p3_true},
        ]

        # Optional live Bloch-McConnell check (NOT frozen into MIT fixture!)
        has_pulseq_bm = False
        if args.pulseq_cest_dir is not None:
            seq_dir = args.pulseq_cest_dir / "seq-library" / "MultiPool_3T_001_0p6uT_80Gauss_DC50_3200ms_GLINT"
            if seq_dir.is_dir():
                mz = np.loadtxt(seq_dir / "M_z_MultiPool_3T_001_0p6uT_80Gauss_DC50_3200ms_GLINT.seq.txt")
                w_all = None
                for line in (seq_dir / "MultiPool_3T_001_0p6uT_80Gauss_DC50_3200ms_GLINT.seq").read_text().splitlines():
                    if line.startswith("offsets_ppm"):
                        w_all = np.array([float(x) for x in line.split()[1:]], dtype=np.float64)
                if w_all is not None:
                    m0_v = float(np.mean(mz[np.abs(w_all) >= 200.0]))
                    sat_mask = np.abs(w_all) < 200.0
                    lorentz_cases.append({
                        "name": "pulseq_multipool_3t_bm",
                        "model": "4pool",
                        "w": w_all[sat_mask].tolist(),
                        "z": (mz[sat_mask] / m0_v).tolist(),
                        "initB0": 0.0,
                        "unlicensedExternal": True,
                    })
                    has_pulseq_bm = True

        py_cfg = {
            "splineCases": spline_cases,
            "magmaBin": "/work/magma.f32",
            "magmaNt": magma_shape[3],
            "magmaNVox": magma_shape[0] * magma_shape[1] * magma_shape[2],
            "magmaOffsets": MAGMA_OFFSETS,
            "pyMagmaB0": "/work/py_m_b0.f32",
            "pyMagmaAsym": "/work/py_m_asym.f32",
            "pyMagmaRex": "/work/py_m_rex.f32",
            "pyMagmaZ": "/work/py_m_z.f32",
            "pyMagmaValid": "/work/py_m_val.u8",
            "pyMagmaRexValid": "/work/py_m_rxv.u8",
            "waterSampleVoxels": water_sample_voxels,
            "gbmBin": "/work/gbm.f32",
            "gbmB0Bin": "/work/gbm_b0.f32",
            "gbmMaskBin": "/work/gbm_mask.u8",
            "gbmNt": gbm_shape[3],
            "gbmNVox": gbm_shape[0] * gbm_shape[1] * gbm_shape[2],
            "gbmOffsets": GBM_OFFSETS,
            "pyGbm_ext_B0": "/work/py_g_ext_b0.f32",
            "pyGbm_ext_Asym": "/work/py_g_ext_asym.f32",
            "pyGbm_ext_Rex": "/work/py_g_ext_rex.f32",
            "pyGbm_ext_Valid": "/work/py_g_ext_val.u8",
            "pyGbm_ext_RexValid": "/work/py_g_ext_rxv.u8",
            "pyGbm_spl_B0": "/work/py_g_spl_b0.f32",
            "pyGbm_spl_Asym": "/work/py_g_spl_asym.f32",
            "pyGbm_spl_Rex": "/work/py_g_spl_rex.f32",
            "pyGbm_spl_Valid": "/work/py_g_spl_val.u8",
            "pyGbm_spl_RexValid": "/work/py_g_spl_rxv.u8",
            "m2Bin": "/work/m2.f32",
            "m2Nt": m2_shape[3],
            "m2NVox": m2_shape[0] * m2_shape[1] * m2_shape[2],
            "pyM2_B0": "/work/py_m2_b0.f32",
            "pyM2_Asym": "/work/py_m2_asym.f32",
            "pyM2_Rex": "/work/py_m2_rex.f32",
            "pyM2_Valid": "/work/py_m2_val.u8",
            "pyM2_RexValid": "/work/py_m2_rxv.u8",
            "lorentzCases": lorentz_cases,
        }

        print("Running Oracle A (pinned Python csaps==1.3.3 + scipy==1.18.1)...")
        py_res = run_python_oracle(work_dir, py_cfg)

        print("Running Oracle B (pinned GNU Octave 8.4 + CEST_EVAL c2015837)...")
        oct_res = run_octave_cest_eval_oracle(work_dir, args.cest_eval_dir, WIDE_4POOL_SAT, z4_clean.tolist(), p4_true)

        # Run our JS @neurodesk/cest-mri engine on every identical input
        print("Running pure-JS @neurodesk/cest-mri engine...")
        node_script = r'''
import fs from "node:fs";
import {
  prepareSmoothingSpline,
  fitSmoothingSpline,
  evalSmoothingSpline,
  fitWaterLorentzianB0,
  evalMultiPoolLorentzian,
  fitMultiPoolLorentzian,
  analyzeCestVolume,
} from "./packages/cest-mri/src/index.js";

const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const out = {};

// Gate 1
const g1 = {};
for (const c of cfg.splineCases) {
  const perP = {};
  for (const p of c.ps) {
    const prep = prepareSmoothingSpline(c.x, p);
    const ws = fitSmoothingSpline(prep, c.y);
    perP[Number(p).toFixed(3)] = c.xq.map((q) => evalSmoothingSpline(prep.x, ws, q));
  }
  g1[c.name] = perP;
}
out.gate1 = g1;

// Helper to read raw binary Float32/Uint8
const readF32 = (p) => {
  const buf = fs.readFileSync(p);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
};
const readU8 = (p) => new Uint8Array(fs.readFileSync(p));
const writeF32 = (p, arr) => fs.writeFileSync(p, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));

// Gate 2: MAGMA 2025
const magmaData = readF32(cfg.magmaBin);
const t0 = performance.now();
const resMagma = analyzeCestVolume(
  { data: magmaData, dims: cfg.magmaShape },
  {
    analysisMode: "asymmetry",
    b0Method: "smoothing_spline",
    offsetsPpm: cfg.magmaOffsets,
    smoothingParam: 0.95,
    b0SearchRangePpm: 1.0,
    m0OffsetMinPpm: 200,
    targetOffsetPpm: 3.5,
    maskThresholdPct: 20,
  }
);
const magmaMs = performance.now() - t0;
writeF32(cfg.jsMagmaB0, resMagma.maps.b0Ppm);
writeF32(cfg.jsMagmaAsym, resMagma.maps.mtrAsymPct);
writeF32(cfg.jsMagmaRex, resMagma.maps.mtrRexPct);
writeF32(cfg.jsMagmaZ, resMagma.maps.zTarget);
out.magmaSummary = { runtimeMs: magmaMs, diagnostics: resMagma.diagnostics, roiSummary: resMagma.roiSummary };

// Gate 2b: Water Lorentzian B0 on 50 sampled phantom voxels
const nVoxM = cfg.magmaShape[0] * cfg.magmaShape[1] * cfg.magmaShape[2];
const satOffsetsM = cfg.magmaOffsets.slice(1);
out.gate2WaterB0 = cfg.waterSampleVoxels.map((v) => {
  const m0 = magmaData[v];
  const z = new Float64Array(satOffsetsM.length);
  for (let t = 0; t < satOffsetsM.length; t++) z[t] = magmaData[(t + 1) * nVoxM + v] / m0;
  return fitWaterLorentzianB0(satOffsetsM, z, { searchRangePpm: 1.0 }).shiftPpm;
});

// Gate 3: Mouse GBM (external B0mapZ4 & smoothing_spline)
const gbmData = readF32(cfg.gbmBin);
const gbmB0 = readF32(cfg.gbmB0Bin);
const gbmMask = readU8(cfg.gbmMaskBin);

const t1 = performance.now();
const resGbmExt = analyzeCestVolume(
  { data: gbmData, dims: cfg.gbmShape, b0Map: gbmB0, mask: gbmMask },
  {
    analysisMode: "asymmetry",
    b0Method: "external",
    offsetsPpm: cfg.gbmOffsets,
    smoothingParam: 0.99,
    m0OffsetMinPpm: 20,
    targetOffsetPpm: 3.5,
  }
);
const gbmExtMs = performance.now() - t1;
writeF32(cfg.jsGbmExtB0, resGbmExt.maps.b0Ppm);
writeF32(cfg.jsGbmExtAsym, resGbmExt.maps.mtrAsymPct);
writeF32(cfg.jsGbmExtRex, resGbmExt.maps.mtrRexPct);
out.gbmExtSummary = { runtimeMs: gbmExtMs, diagnostics: resGbmExt.diagnostics, roiSummary: resGbmExt.roiSummary };

const resGbmSpl = analyzeCestVolume(
  { data: gbmData, dims: cfg.gbmShape, mask: gbmMask },
  {
    analysisMode: "asymmetry",
    b0Method: "smoothing_spline",
    offsetsPpm: cfg.gbmOffsets,
    smoothingParam: 0.99,
    b0SearchRangePpm: 1.0,
    m0OffsetMinPpm: 20,
    targetOffsetPpm: 3.5,
  }
);
writeF32(cfg.jsGbmSplB0, resGbmSpl.maps.b0Ppm);
writeF32(cfg.jsGbmSplAsym, resGbmSpl.maps.mtrAsymPct);
writeF32(cfg.jsGbmSplRex, resGbmSpl.maps.mtrRexPct);
out.gbmSplSummary = { diagnostics: resGbmSpl.diagnostics, roiSummary: resGbmSpl.roiSummary };

// Gate 3d: Shipped Example 2 (Mouse Brain m2, auto 20% M0 mask + smoothing_spline p=0.99)
const m2Data = readF32(cfg.m2Bin);
const resM2 = analyzeCestVolume(
  { data: m2Data, dims: cfg.m2Shape },
  {
    analysisMode: "asymmetry",
    b0Method: "smoothing_spline",
    offsetsPpm: cfg.gbmOffsets,
    smoothingParam: 0.99,
    b0SearchRangePpm: 1.0,
    m0OffsetMinPpm: 20,
    targetOffsetPpm: 3.5,
    maskThresholdPct: 20,
  }
);
writeF32(cfg.jsM2B0, resM2.maps.b0Ppm);
writeF32(cfg.jsM2Asym, resM2.maps.mtrAsymPct);
writeF32(cfg.jsM2Rex, resM2.maps.mtrRexPct);
out.m2Summary = { diagnostics: resM2.diagnostics, roiSummary: resM2.roiSummary };

// Gate 4 & Gate 5
const g4 = {};
for (const c of cfg.lorentzCases) {
  const opts = { model: c.model, b0SearchRangePpm: 1.0 };
  if (c.fixedB0 !== undefined) opts.fixedB0 = c.fixedB0;
  else opts.initialB0 = c.initB0 ?? 0;
  const fit = fitMultiPoolLorentzian(c.w, c.z, opts);
  g4[c.name] = {
    params: Array.from(fit.params),
    rmse: fit.rmse,
    mtrRexAmidePct: fit.mtrRexAmidePct,
    converged: fit.converged,
    hitBound: fit.hitBound,
  };
}
out.gate4 = g4;
out.gate5Fwd = Array.from(evalMultiPoolLorentzian(cfg.octW, cfg.octPTrue, "4pool"));
const zLabTrue = evalMultiPoolLorentzian([cfg.octPTrue[3] + 3.5], cfg.octPTrue, "4pool")[0];
const zRefTrue = zLabTrue + cfg.octPTrue[4];
out.gate5RexTrue = 100 * (1 / zLabTrue - 1 / zRefTrue);

fs.writeFileSync(process.argv[2], JSON.stringify(out));
'''
        js_cfg = {
            "splineCases": spline_cases,
            "magmaBin": str(magma_bin),
            "magmaShape": magma_shape,
            "magmaOffsets": MAGMA_OFFSETS,
            "jsMagmaB0": str(work_dir / "js_m_b0.f32"),
            "jsMagmaAsym": str(work_dir / "js_m_asym.f32"),
            "jsMagmaRex": str(work_dir / "js_m_rex.f32"),
            "jsMagmaZ": str(work_dir / "js_m_z.f32"),
            "waterSampleVoxels": water_sample_voxels,
            "gbmBin": str(gbm_bin),
            "gbmB0Bin": str(gbm_b0_bin),
            "gbmMaskBin": str(gbm_mask_bin),
            "gbmShape": gbm_shape,
            "gbmOffsets": GBM_OFFSETS,
            "jsGbmExtB0": str(work_dir / "js_g_ext_b0.f32"),
            "jsGbmExtAsym": str(work_dir / "js_g_ext_asym.f32"),
            "jsGbmExtRex": str(work_dir / "js_g_ext_rex.f32"),
            "jsGbmSplB0": str(work_dir / "js_g_spl_b0.f32"),
            "jsGbmSplAsym": str(work_dir / "js_g_spl_asym.f32"),
            "jsGbmSplRex": str(work_dir / "js_g_spl_rex.f32"),
            "m2Bin": str(m2_bin),
            "m2Shape": m2_shape,
            "jsM2B0": str(work_dir / "js_m2_b0.f32"),
            "jsM2Asym": str(work_dir / "js_m2_asym.f32"),
            "jsM2Rex": str(work_dir / "js_m2_rex.f32"),
            "lorentzCases": lorentz_cases,
            "octW": WIDE_4POOL_SAT,
            "octPTrue": p4_true,
        }
        js_res = run_node_js(node_script, js_cfg, work_dir)

        # ===== Evaluate ALL 5 GATES =====
        print("\n=== GATE 1: Reinsch Cubic Smoothing Spline vs csaps==1.3.3 ===")
        g1_max = 0.0
        for case in spline_cases:
            for p in case["ps"]:
                pk = f"{float(p):.3f}"
                a = np.array(js_res["gate1"][case["name"]][pk], dtype=np.float64)
                b = np.array(py_res["gate1"][case["name"]][pk], dtype=np.float64)
                diff = float(np.max(np.abs(a - b)))
                g1_max = max(g1_max, diff)
                print(f"  [{case['name']} p={p}] max_abs={diff:.3e}")
                if diff > 1e-13:
                    raise AssertionError(f"Gate 1 failed on {case['name']} p={p}: {diff:.3e}")

        print("\n=== GATE 2: Real Example 1 (MAGMA_2025 3T Phantom, 28,178 voxels) ===")
        val_m = np.fromfile(work_dir / "py_m_val.u8", dtype=np.uint8) > 0
        rxv_m = np.fromfile(work_dir / "py_m_rxv.u8", dtype=np.uint8) > 0
        assert int(val_m.sum()) == js_res["magmaSummary"]["diagnostics"]["validVoxels"], "MAGMA valid voxel count mismatch"
        assert int(rxv_m.sum()) == js_res["magmaSummary"]["diagnostics"]["rexValidVoxels"], "MAGMA rex valid count mismatch"
        g2_b0 = compare_arrays("MAGMA dB0 (ppm)", np.fromfile(work_dir / "js_m_b0.f32", dtype=np.float32), np.fromfile(work_dir / "py_m_b0.f32", dtype=np.float32), val_m, 1e-5)
        g2_asym = compare_arrays("MAGMA MTRasym (%)", np.fromfile(work_dir / "js_m_asym.f32", dtype=np.float32), np.fromfile(work_dir / "py_m_asym.f32", dtype=np.float32), val_m, 1e-4)
        g2_rex = compare_arrays("MAGMA MTRrex (%)", np.fromfile(work_dir / "js_m_rex.f32", dtype=np.float32), np.fromfile(work_dir / "py_m_rex.f32", dtype=np.float32), rxv_m, 1e-3)
        g2_z = compare_arrays("MAGMA Z(3.5)", np.fromfile(work_dir / "js_m_z.f32", dtype=np.float32), np.fromfile(work_dir / "py_m_z.f32", dtype=np.float32), val_m, 1e-6)
        w_diff = float(np.max(np.abs(np.array(js_res["gate2WaterB0"]) - np.array(py_res["gate2WaterB0"]))))
        print(f"  [MAGMA 1-pool water Lorentzian B0 (50 vox)] max_abs={w_diff:.3e} ppm (gate <= 1e-4)")
        if w_diff > 1e-4:
            raise AssertionError(f"Gate 2 water Lorentzian B0 failed: {w_diff:.3e}")
        print(f"  [MAGMA JS runtime]: {js_res['magmaSummary']['runtimeMs']:.1f} ms")

        print("\n=== GATE 3: Real Example 2 (11.7T Mouse GBM, 1,072 brain voxels) ===")
        val_ge = np.fromfile(work_dir / "py_g_ext_val.u8", dtype=np.uint8) > 0
        rxv_ge = np.fromfile(work_dir / "py_g_ext_rxv.u8", dtype=np.uint8) > 0
        assert int(val_ge.sum()) == js_res["gbmExtSummary"]["diagnostics"]["validVoxels"], "GBM ext valid mismatch"
        assert int(rxv_ge.sum()) == js_res["gbmExtSummary"]["diagnostics"]["rexValidVoxels"], "GBM ext rex valid mismatch"
        g3a_asym = compare_arrays("GBM ext MTRasym (%)", np.fromfile(work_dir / "js_g_ext_asym.f32", dtype=np.float32), np.fromfile(work_dir / "py_g_ext_asym.f32", dtype=np.float32), val_ge, 1e-4)
        g3a_rex = compare_arrays("GBM ext MTRrex (%)", np.fromfile(work_dir / "js_g_ext_rex.f32", dtype=np.float32), np.fromfile(work_dir / "py_g_ext_rex.f32", dtype=np.float32), rxv_ge, 1e-3)

        val_gs = np.fromfile(work_dir / "py_g_spl_val.u8", dtype=np.uint8) > 0
        rxv_gs = np.fromfile(work_dir / "py_g_spl_rxv.u8", dtype=np.uint8) > 0
        assert int(val_gs.sum()) == js_res["gbmSplSummary"]["diagnostics"]["validVoxels"], "GBM spl valid mismatch"
        g3b_b0 = compare_arrays("GBM spl dB0 (ppm)", np.fromfile(work_dir / "js_g_spl_b0.f32", dtype=np.float32), np.fromfile(work_dir / "py_g_spl_b0.f32", dtype=np.float32), val_gs, 1e-5)
        g3b_asym = compare_arrays("GBM spl MTRasym (%)", np.fromfile(work_dir / "js_g_spl_asym.f32", dtype=np.float32), np.fromfile(work_dir / "py_g_spl_asym.f32", dtype=np.float32), val_gs, 1e-4)
        print(f"  [GBM ext JS runtime]: {js_res['gbmExtSummary']['runtimeMs']:.1f} ms")

        val_m2 = np.fromfile(work_dir / "py_m2_val.u8", dtype=np.uint8) > 0
        rxv_m2 = np.fromfile(work_dir / "py_m2_rxv.u8", dtype=np.uint8) > 0
        assert int(val_m2.sum()) == js_res["m2Summary"]["diagnostics"]["validVoxels"], "Mouse m2 valid mismatch"
        assert int(rxv_m2.sum()) == js_res["m2Summary"]["diagnostics"]["rexValidVoxels"], "Mouse m2 rex valid mismatch"
        g3d_b0 = compare_arrays("Mouse m2 dB0 (ppm)", np.fromfile(work_dir / "js_m2_b0.f32", dtype=np.float32), np.fromfile(work_dir / "py_m2_b0.f32", dtype=np.float32), val_m2, 1e-5)
        g3d_asym = compare_arrays("Mouse m2 MTRasym (%)", np.fromfile(work_dir / "js_m2_asym.f32", dtype=np.float32), np.fromfile(work_dir / "py_m2_asym.f32", dtype=np.float32), val_m2, 1e-4)
        g3d_rex = compare_arrays("Mouse m2 MTRrex (%)", np.fromfile(work_dir / "js_m2_rex.f32", dtype=np.float32), np.fromfile(work_dir / "py_m2_rex.f32", dtype=np.float32), rxv_m2, 1e-3)

        pub_check = None
        if args.gbm_zip is not None and args.gbm_zip.is_file():
            with zipfile.ZipFile(args.gbm_zip) as zf:
                mtr_pub = loadmat(io.BytesIO(zf.read("In_vivo-MRI_aggressive_v_less_agressive_GBM_tumors_in_mice_mode/MRI Results-Main/APT Data/m1/pwr4_brainMTRmap@35ppm_MTRdata.mat")))["MTR"].ravel(order="F") * 100.0
            js_ext_asym = np.fromfile(work_dir / "js_g_ext_asym.f32", dtype=np.float32)
            pub_check = {}
            for roi_id in [1, 2, 3]:
                rm = (gbm_mask == roi_id) & val_ge
                pub_mean = float(np.mean(mtr_pub[rm]))
                js_mean = float(np.mean(js_ext_asym[rm]))
                diff = abs(js_mean - pub_mean)
                print(f"  [GBM ROI {roi_id} vs published SciAdv map] js={js_mean:+.3f}% pub={pub_mean:+.3f}% diff={diff:.3f}% (gate <= 0.05%)")
                if diff > 0.05:
                    raise AssertionError(f"GBM ROI {roi_id} vs published map failed: diff={diff:.3f}%")
                pub_check[f"ROI {roi_id}"] = {"jsMeanPct": js_mean, "publishedMeanPct": pub_mean, "absDiffPct": diff}

        print("\n=== GATE 4: Multi-Pool Lorentzian Fitting vs SciPy least_squares(trf) ===")
        g4_summary = {}
        for c in lorentz_cases:
            nm = c["name"]
            jp = np.array(js_res["gate4"][nm]["params"], dtype=np.float64)
            pp = np.array(py_res["gate4"][nm]["params"], dtype=np.float64)
            p_diff = float(np.max(np.abs(jp - pp)))
            r_diff = abs(js_res["gate4"][nm]["rmse"] - py_res["gate4"][nm]["rmse"])
            rex_diff = abs(js_res["gate4"][nm]["mtrRexAmidePct"] - py_res["gate4"][nm]["mtrRexAmidePct"])
            print(f"  [{nm}] max_param_diff={p_diff:.3e} rmse_diff={r_diff:.3e} rex_diff={rex_diff:.3e} (rmse={js_res['gate4'][nm]['rmse']:.5f})")
            if p_diff > 1e-4 or r_diff > 1e-6 or not np.isfinite(rex_diff) or rex_diff > 1e-4:
                raise AssertionError(f"Gate 4 failed on {nm}: p_diff={p_diff:.3e}, r_diff={r_diff:.3e}, rex_diff={rex_diff:.3e}")
            if not c.get("unlicensedExternal"):
                g4_summary[nm] = {
                    "model": c["model"],
                    "fixedB0": c.get("fixedB0"),
                    "initB0": c.get("initB0"),
                    "w": c["w"],
                    "z": c["z"],
                    "oracleParams": pp.tolist(),
                    "oracleRmse": py_res["gate4"][nm]["rmse"],
                    "oracleMtrRexAmidePct": py_res["gate4"][nm]["mtrRexAmidePct"],
                    "maxParamDiff": p_diff,
                }

        print("\n=== GATE 5: Headless GNU Octave 8.4 + CEST_EVAL (c2015837) ===")
        fwd_diff = float(np.max(np.abs(np.array(js_res["gate5Fwd"]) - np.array(oct_res["zFwd"]))))
        rex_true_diff = abs(js_res["gate5RexTrue"] - oct_res["mtrRexAmideTruePct"])
        pfit_diff = float(np.max(np.abs(np.array(js_res["gate4"]["4pool_clean_joint"]["params"]) - np.array(oct_res["pFit"]))))
        rex_fit_diff = abs(js_res["gate4"]["4pool_clean_joint"]["mtrRexAmidePct"] - oct_res["mtrRexAmideFitPct"])
        print(f"  [CEST_EVAL lorentzfit4pool forward] max_abs={fwd_diff:.3e} (gate <= 1e-13)")
        print(f"  [CEST_EVAL fitmodelfunc_ANA MTR_Rex,amide] diff={rex_true_diff:.3e}% (gate <= 1e-12)")
        print(f"  [Octave lsqcurvefit adapted 10-param fit] max_param_diff={pfit_diff:.3e} rex_diff={rex_fit_diff:.3e}% (gate <= 1e-4)")
        if fwd_diff > 1e-13 or rex_true_diff > 1e-12 or pfit_diff > 1e-4 or not np.isfinite(rex_fit_diff) or rex_fit_diff > 1e-4:
            raise AssertionError(
                f"Gate 5 failed: fwd={fwd_diff:.3e}, rex={rex_true_diff:.3e}, pfit={pfit_diff:.3e}, rex_fit={rex_fit_diff:.3e}"
            )

        print("\nALL 5 DUAL-CONTAINER ORACLE GATES PASSED!")

        if args.write_fixture:
            fixture = {
                "generatedBy": "packages/cest-mri/validation/verify_reference.py",
                "oracles": {
                    "pythonImage": PYTHON_IMAGE,
                    "pythonPackages": {"numpy": "2.5.5", "scipy": "1.18.1", "csaps": "1.3.3"},
                    "octaveImage": OCTAVE_IMAGE,
                    "cestEvalCommit": CEST_EVAL_COMMIT,
                },
                "hfDatasetCommit": HF_COMMIT,
                "gate1Spline": {
                    "maxAbsDiff": g1_max,
                    "cases": [
                        {
                            "name": c["name"],
                            "x": c["x"],
                            "y": c["y"],
                            "xq": c["xq"],
                            "expectedByP": py_res["gate1"][c["name"]],
                        }
                        for c in spline_cases
                    ],
                },
                "gate2MagmaSummary": {
                    "diagnostics": js_res["magmaSummary"]["diagnostics"],
                    "roiSummary": js_res["magmaSummary"]["roiSummary"],
                    "parity": {"b0": g2_b0, "mtrAsym": g2_asym, "mtrRex": g2_rex, "zTarget": g2_z, "waterLorentzianMaxAbsPpm": w_diff},
                },
                "gate3GbmSummary": {
                    "external": {
                        "diagnostics": js_res["gbmExtSummary"]["diagnostics"],
                        "roiSummary": js_res["gbmExtSummary"]["roiSummary"],
                        "parity": {"mtrAsym": g3a_asym, "mtrRex": g3a_rex},
                        "publishedRoiCrossCheck": pub_check,
                    },
                    "spline": {
                        "diagnostics": js_res["gbmSplSummary"]["diagnostics"],
                        "roiSummary": js_res["gbmSplSummary"]["roiSummary"],
                        "parity": {"b0": g3b_b0, "mtrAsym": g3b_asym},
                    },
                    "m2Spline": {
                        "diagnostics": js_res["m2Summary"]["diagnostics"],
                        "roiSummary": js_res["m2Summary"]["roiSummary"],
                        "parity": {"b0": g3d_b0, "mtrAsym": g3d_asym, "mtrRex": g3d_rex},
                    },
                },
                "gate4Lorentzian": g4_summary,
                "gate5OctaveCestEval": {
                    "w": WIDE_4POOL_SAT,
                    "pTrue": p4_true,
                    "zFwd": oct_res["zFwd"],
                    "mtrRexAmideTruePct": oct_res["mtrRexAmideTruePct"],
                    "octaveFitParams": oct_res["pFit"],
                    "octaveFitMtrRexAmidePct": oct_res["mtrRexAmideFitPct"],
                    "forwardMaxAbsDiff": fwd_diff,
                    "rexTrueAbsDiffPct": rex_true_diff,
                    "fitMaxParamDiff": pfit_diff,
                },
            }
            fx_path = repo_root() / "packages" / "cest-mri" / "test" / "fixtures" / "cest-oracle-reference.json"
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
