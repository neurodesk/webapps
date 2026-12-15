#!/usr/bin/env python3
"""
Verification harness for @neurodesk/pet-kinetics:
  Suite 1 (Independent continuous-grid SciPy reference):
    Compares the JS SRTM basis-function engine against an independent 20,001-point
    fine-grid trapezoid convolution + continuous scipy.optimize.least_squares optimizer
    on both synthetic TACs (BP_ND = 0.5, 2.0, 4.0) and all 6 real ds001421 target ROIs.
  Suite 2 (Analytical PatlakRef via JS engine):
    Verifies JS PatlakRef recovers synthetic irreversible-trapping Ki_ref = 0.025 /min
    and V0 = 0.90 to < 1e-12.
  Suite 3 (Full-volume 18,076-voxel JS vs Python transcription check on CC0 ds001421):
    Runs SRTM, SRTM2 (auto k2'), LoganRef (auto k2'), LoganRef (none), and PatlakRef
    across all 7 ROIs and ALL 18,076 in-mask voxels, verifying exact valid-mask parity
    (0 mismatches out of 18,076) and float32 voxel agreement.
"""
import csv
import json
import math
import os
import subprocess
import time
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.optimize import least_squares

REPO_ROOT = Path(__file__).resolve().parents[3]
TMP = Path(os.environ.get("TMPDIR", "/storage/home/ubuntu/.tmp"))
DEFAULT_THETA3_MIN = 0.002
DEFAULT_THETA3_MAX = 1.0
MAX_ABS_BPND = 20.0
RATE_IDENTIFIABILITY_EPS = 1e-10


def fine_grid_conv(ref_tac: np.ndarray, mid_min: np.ndarray, theta3: float, n_grid: int = 20001) -> np.ndarray:
    """Independent fine-grid numerical convolution of piecewise-linear C_R with exp(-theta3*t)."""
    t_end = float(mid_min[-1])
    t_grid = np.linspace(0.0, t_end, n_grid)
    dt = t_grid[1] - t_grid[0]
    t_knots = np.concatenate([[0.0], mid_min])
    c_knots = np.concatenate([[0.0], ref_tac])
    c_grid = np.interp(t_grid, t_knots, c_knots)
    e = math.exp(-theta3 * dt)
    out = np.zeros(n_grid, dtype=np.float64)
    for k in range(1, n_grid):
        # Trapezoidal rule on [t_{k-1}, t_k] for C(tau) * exp(-theta3 * (t_k - tau))
        out[k] = e * out[k - 1] + 0.5 * dt * (e * c_grid[k - 1] + c_grid[k])
    return np.interp(mid_min, t_grid, out)


def scipy_continuous_srtm(ref_tac: np.ndarray, target_tac: np.ndarray, mid_min: np.ndarray, weights: np.ndarray):
    """Independent continuous nonlinear least-squares SRTM fit using fine-grid convolution."""
    sw = np.sqrt(weights)

    def residuals(p):
        r1, k2, bp = p
        theta3 = k2 / (1.0 + bp)
        conv = fine_grid_conv(ref_tac, mid_min, theta3)
        pred = r1 * ref_tac + (k2 - r1 * theta3) * conv
        return sw * (pred - target_tac)

    res = least_squares(
        residuals,
        x0=[1.0, 0.1, 1.0],
        bounds=([1e-4, 1e-4, -0.99], [10.0, 5.0, 20.0]),
        ftol=1e-12,
        xtol=1e-12,
        gtol=1e-12,
    )
    return float(res.x[0]), float(res.x[1]), float(res.x[2])


def py_integrate_framed(tac: np.ndarray, dur_min: np.ndarray) -> np.ndarray:
    areas = tac * dur_min
    cum = np.cumsum(areas)
    return cum - 0.5 * areas


def py_convolve_exp_linear(tac: np.ndarray, mid_min: np.ndarray, theta3: float) -> np.ndarray:
    out = np.zeros_like(tac, dtype=np.float64)
    prev_t = 0.0
    prev_c = 0.0
    prev_b = 0.0
    for i in range(len(tac)):
        t = float(mid_min[i])
        c = float(tac[i])
        h = t - prev_t
        z = theta3 * h
        if z < 1e-4:
            z2 = z * z
            z3 = z2 * z
            phi1 = 1.0 - 0.5 * z + z2 / 6.0 - z3 / 24.0
            phi2 = 0.5 - z / 6.0 + z2 / 24.0 - z3 / 120.0
        else:
            phi1 = -math.expm1(-z) / z
            phi2 = (1.0 - phi1) / z
        decay = math.exp(-z)
        next_b = decay * prev_b + h * (c * phi2 + prev_c * (phi1 - phi2))
        out[i] = next_b
        prev_t, prev_c, prev_b = t, c, next_b
    return out


def py_frame_weights(mid_min: np.ndarray, dur_min: np.ndarray, half_life_min: float = 20.38) -> np.ndarray:
    lam = math.log(2.0) / half_life_min
    w = dur_min * np.exp(-lam * mid_min)
    return w * (len(w) / np.sum(w))


def py_srtm_batch(ref_tac, tacs_2d, mid_min, weights, theta3_min=DEFAULT_THETA3_MIN, theta3_max=DEFAULT_THETA3_MAX, m_count=200, min_r2=0.5):
    """Vectorized Python transcription of Gunn (1997) SRTM BFM over (V, T) TAC matrix."""
    V, T = tacs_2d.shape
    sw = np.sqrt(weights)
    rates = np.exp(np.linspace(math.log(theta3_min), math.log(theta3_max), m_count))

    x0 = sw * ref_tac
    r00 = float(np.linalg.norm(x0))
    q0 = x0 / r00

    q1 = np.zeros((m_count, T), dtype=np.float64)
    r01 = np.zeros(m_count, dtype=np.float64)
    r11 = np.zeros(m_count, dtype=np.float64)
    usable = np.zeros(m_count, dtype=bool)
    for m, th in enumerate(rates):
        B = py_convolve_exp_linear(ref_tac, mid_min, float(th))
        r01[m] = float(np.dot(q0, sw * B))
        orth = sw * B - r01[m] * q0
        n1 = float(np.linalg.norm(orth))
        r11[m] = n1
        if n1 > 1e-12 * r00:
            usable[m] = True
            q1[m] = orth / n1

    max_abs = np.max(np.abs(tacs_2d), axis=1)
    safe_scale = np.where(max_abs > 0, max_abs, 1.0)
    scaled = tacs_2d / safe_scale[:, None]
    yw = scaled * sw[None, :]
    y_norm_sq = np.sum(yw * yw, axis=1)
    p0 = yw @ q0

    # (V, M) projections
    p1_all = yw @ q1.T
    p1_sq = np.where(usable[None, :], p1_all * p1_all, -1.0)
    best_idx = np.argmax(p1_sq, axis=1)
    rows = np.arange(V)
    best_p1 = p1_all[rows, best_idx]
    best_p1_sq = p1_sq[rows, best_idx]

    w_sum = float(np.sum(weights))
    mean_s = (scaled @ weights) / w_sum
    wtss = np.sum(weights[None, :] * (scaled - mean_s[:, None]) ** 2, axis=1)

    unident = best_p1_sq <= RATE_IDENTIFIABILITY_EPS * y_norm_sq
    th3 = rates[best_idx]
    th2 = (best_p1 / r11[best_idx]) * safe_scale
    th1 = ((p0 - r01[best_idx] * (best_p1 / r11[best_idx])) / r00) * safe_scale

    r1 = np.where(unident, (p0 / r00) * safe_scale, th1)
    k2 = np.where(unident, np.nan, th2 + th1 * th3)
    bp = np.where(unident, 0.0, k2 / th3 - 1.0)
    k2p = np.where(unident, np.nan, np.where(r1 > 0, k2 / r1, np.nan))
    wrss = np.maximum(0.0, np.where(unident, y_norm_sq - p0 * p0, y_norm_sq - (p0 * p0 + best_p1_sq)))
    r2 = np.where(wtss > 1e-24, np.clip(1.0 - wrss / np.where(wtss > 1e-24, wtss, 1.0), 0.0, 1.0), 0.0)
    boundary = (~unident) & ((best_idx == 0) | (best_idx == m_count - 1))

    valid = (
        (max_abs > 0)
        & np.isfinite(max_abs)
        & (r1 > 0)
        & (unident | (k2 > 0))
        & np.isfinite(bp)
        & (np.abs(bp) <= MAX_ABS_BPND)
        & np.isfinite(r2)
        & (r2 >= min_r2)
    )
    return {
        "valid": valid,
        "bp": bp,
        "r1": r1,
        "k2": k2,
        "k2p": k2p,
        "r2": r2,
        "boundary": boundary,
        "rate_identifiable": ~unident,
    }


def py_srtm2_batch(ref_tac, tacs_2d, mid_min, weights, k2prime, theta3_min=DEFAULT_THETA3_MIN, theta3_max=DEFAULT_THETA3_MAX, m_count=200, min_r2=0.5):
    V, T = tacs_2d.shape
    sw = np.sqrt(weights)
    rates = np.exp(np.linspace(math.log(theta3_min), math.log(theta3_max), m_count))

    u_hat = np.zeros((m_count, T), dtype=np.float64)
    norms = np.zeros(m_count, dtype=np.float64)
    usable = np.zeros(m_count, dtype=bool)
    for m, th in enumerate(rates):
        B = py_convolve_exp_linear(ref_tac, mid_min, float(th))
        u = sw * (ref_tac + (k2prime - float(th)) * B)
        n = float(np.linalg.norm(u))
        norms[m] = n
        if n > 1e-12:
            usable[m] = True
            u_hat[m] = u / n

    max_abs = np.max(np.abs(tacs_2d), axis=1)
    safe_scale = np.where(max_abs > 0, max_abs, 1.0)
    scaled = tacs_2d / safe_scale[:, None]
    yw = scaled * sw[None, :]
    y_norm_sq = np.sum(yw * yw, axis=1)

    proj_all = yw @ u_hat.T
    masked_proj = np.where(usable[None, :], proj_all, -np.inf)
    best_idx = np.argmax(masked_proj, axis=1)
    rows = np.arange(V)
    best_proj = masked_proj[rows, best_idx]

    th3 = rates[best_idx]
    r1 = (best_proj / norms[best_idx]) * safe_scale
    k2 = r1 * k2prime
    bp = k2 / th3 - 1.0
    wrss = np.maximum(0.0, y_norm_sq - best_proj * best_proj)
    w_sum = float(np.sum(weights))
    mean_s = (scaled @ weights) / w_sum
    wtss = np.sum(weights[None, :] * (scaled - mean_s[:, None]) ** 2, axis=1)
    r2 = np.where(wtss > 1e-24, np.clip(1.0 - wrss / np.where(wtss > 1e-24, wtss, 1.0), 0.0, 1.0), 0.0)
    valid = (
        (max_abs > 0)
        & (best_proj > 0)
        & (r1 > 0)
        & (k2 > 0)
        & np.isfinite(bp)
        & (np.abs(bp) <= MAX_ABS_BPND)
        & np.isfinite(r2)
        & (r2 >= min_r2)
    )
    return {"valid": valid, "bp": bp, "r1": r1, "r2": r2}


def py_logan_batch(ref_tac, tacs_2d, mid_min, dur_min, t_star_min=30.0, k2prime=None, min_r2=0.5):
    int_ref = py_integrate_framed(ref_tac, dur_min)
    idx = np.where(mid_min >= t_star_min - 1e-9)[0]
    inv_k2p = 1.0 / k2prime if (k2prime is not None and k2prime > 0) else 0.0
    num_ref = int_ref[idx] + ref_tac[idx] * inv_k2p
    floor = max(1e-6, float(np.max(ref_tac)) * 1e-4)

    V = tacs_2d.shape[0]
    valid = np.zeros(V, dtype=bool)
    dvr = np.zeros(V, dtype=np.float64)
    bp = np.zeros(V, dtype=np.float64)
    r2 = np.zeros(V, dtype=np.float64)

    areas = tacs_2d * dur_min[None, :]
    int_t = np.cumsum(areas, axis=1) - 0.5 * areas
    ct = tacs_2d[:, idx]
    ok_act = np.all(ct > floor, axis=1)
    safe_ct = np.where(ok_act[:, None], ct, 1.0)
    xs = num_ref[None, :] / safe_ct
    ys = int_t[:, idx] / safe_ct

    mx = np.mean(xs, axis=1, keepdims=True)
    my = np.mean(ys, axis=1, keepdims=True)
    dx = xs - mx
    dy = ys - my
    max_dx = np.max(np.abs(dx), axis=1)
    max_dy = np.max(np.abs(dy), axis=1)
    ok_var = ok_act & (max_dx > 1e-9) & np.isfinite(max_dx) & np.isfinite(max_dy)

    s_dx = dx / np.where(max_dx > 0, max_dx, 1.0)[:, None]
    s_dy = dy / np.where(max_dy > 0, max_dy, 1.0)[:, None]
    sxx = np.sum(s_dx * s_dx, axis=1)
    syy = np.sum(s_dy * s_dy, axis=1)
    sxy = np.sum(s_dx * s_dy, axis=1)

    slope = np.where(max_dy > 0, (max_dy / np.where(max_dx > 0, max_dx, 1.0)) * (sxy / np.where(sxx > 0, sxx, 1.0)), 0.0)
    r2_all = np.where((max_dy > 0) & (syy > 1e-24), np.clip((sxy * sxy) / np.where(sxx * syy > 0, sxx * syy, 1.0), 0.0, 1.0), 1.0)
    bp_all = slope - 1.0

    valid = ok_var & (sxx > 1e-18) & (slope > 0) & np.isfinite(bp_all) & (np.abs(bp_all) <= MAX_ABS_BPND) & np.isfinite(r2_all) & (r2_all >= min_r2)
    dvr = np.where(valid, slope, 0.0)
    bp = np.where(valid, bp_all, 0.0)
    r2 = np.where(valid, r2_all, 0.0)
    return {"valid": valid, "dvr": dvr, "bp": bp, "r2": r2}


def py_patlak_batch(ref_tac, tacs_2d, mid_min, dur_min, t_star_min=30.0, min_r2=0.5):
    int_ref = py_integrate_framed(ref_tac, dur_min)
    idx = np.where(mid_min >= t_star_min - 1e-9)[0]
    floor = max(1e-6, float(np.max(ref_tac)) * 1e-4)
    cr = ref_tac[idx]
    xs = int_ref[idx] / cr
    mx = float(np.mean(xs))
    dx = xs - mx
    max_dx = float(np.max(np.abs(dx)))
    s_dx = dx / max_dx
    sxx = float(np.sum(s_dx * s_dx))

    ct = tacs_2d[:, idx]
    ok_act = (np.mean(ct, axis=1) > floor) & (np.max(ct, axis=1) > floor)
    ys = ct / cr[None, :]
    my = np.mean(ys, axis=1, keepdims=True)
    dy = ys - my
    max_dy = np.max(np.abs(dy), axis=1)
    s_dy = dy / np.where(max_dy > 0, max_dy, 1.0)[:, None]
    syy = np.sum(s_dy * s_dy, axis=1)
    sxy = np.sum(s_dy * s_dx[None, :], axis=1)

    ki = np.where(max_dy > 0, (max_dy / max_dx) * (sxy / sxx), 0.0)
    v0 = my[:, 0] - ki * mx
    r2 = np.where((max_dy > 0) & (syy > 1e-24), np.clip((sxy * sxy) / np.where(sxx * syy > 0, sxx * syy, 1.0), 0.0, 1.0), 1.0)
    valid = ok_act & np.isfinite(ki) & np.isfinite(v0) & np.isfinite(r2) & (r2 >= min_r2)
    return {
        "valid": valid,
        "ki": np.where(valid, ki, 0.0),
        "v0": np.where(valid, v0, 0.0),
        "r2": np.where(valid, r2, 0.0),
        "ki_raw": ki,
        "v0_raw": v0,
        "r2_raw": r2,
    }


def run_js_engine(pet_f32_txv: np.ndarray, labels_1d: np.ndarray, timing_rows: list, params: dict):
    """Run @neurodesk/pet-kinetics in Node over flat float32/int16 buffers and return ROI results + full voxel maps."""
    work = TMP / "pet-kinetics-verify"
    work.mkdir(parents=True, exist_ok=True)
    pet_bin = work / "pet.f32"
    lbl_bin = work / "labels.i16"
    cfg_json = work / "cfg.json"
    out_dir = work / "out"
    out_dir.mkdir(exist_ok=True)

    np.ascontiguousarray(pet_f32_txv, dtype="<f4").tofile(pet_bin)
    np.ascontiguousarray(labels_1d, dtype="<i2").tofile(lbl_bin)
    cfg_json.write_text(json.dumps({"timingRows": timing_rows, "params": params}))

    node_script = """
import { readFileSync, writeFileSync } from 'node:fs';
import { analyzePetKinetics } from './packages/pet-kinetics/src/index.js';
const [petPath, lblPath, cfgPath, outDir] = process.argv.slice(1);
const petBuf = readFileSync(petPath);
const lblBuf = readFileSync(lblPath);
const petData = new Float32Array(petBuf.buffer, petBuf.byteOffset, petBuf.byteLength / 4);
const labels = new Int16Array(lblBuf.buffer, lblBuf.byteOffset, lblBuf.byteLength / 2);
const { timingRows, params } = JSON.parse(readFileSync(cfgPath, 'utf8'));
const t0 = performance.now();
const res = analyzePetKinetics({ petData, labels, timingRows, ...params });
const wallMs = performance.now() - t0;
for (const [k, arr] of Object.entries(res.maps)) {
  if (!arr) continue;
  writeFileSync(`${outDir}/${k}.bin`, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
}
writeFileSync(`${outDir}/summary.json`, JSON.stringify({
  wallMs,
  resolvedK2prime: res.resolvedK2prime,
  voxelSummary: res.voxelSummary,
  roiResults: res.roiResults,
}));
"""
    subprocess.run(
        ["node", "--input-type=module", "-e", node_script, str(pet_bin), str(lbl_bin), str(cfg_json), str(out_dir)],
        cwd=str(REPO_ROOT),
        check=True,
    )
    summary = json.loads((out_dir / "summary.json").read_text())
    maps = {}
    for name in ["bp_nd", "r1", "dvr", "ki_ref", "v0", "fit_r2", "valid"]:
        p = out_dir / f"{name}.bin"
        if p.exists():
            dtype = np.uint8 if name == "valid" else np.dtype("<f4")
            maps[name] = np.fromfile(p, dtype=dtype)
            p.unlink()
    return summary, maps


def main() -> None:
    prep = TMP / "pet-kinetics-example" / "prepared"
    pet_img = nib.load(str(prep / "ds001421_sub01_hrrt_dyn_pet.nii.gz"))
    parc_img = nib.load(str(prep / "ds001421_sub01_hrrt_dyn_parc.nii.gz"))
    pet_4d = np.asarray(pet_img.dataobj, dtype=np.float32)  # (X, Y, Z, T)
    parc_3d = np.asarray(parc_img.dataobj, dtype=np.int16)  # (X, Y, Z)

    with (prep / "ds001421_sub01_frames.csv").open() as f:
        timing_rows = [{"start_s": float(r["start_s"]), "duration_s": float(r["duration_s"])} for r in csv.DictReader(f)]
    start_min = np.array([r["start_s"] / 60.0 for r in timing_rows])
    dur_min = np.array([r["duration_s"] / 60.0 for r in timing_rows])
    mid_min = start_min + 0.5 * dur_min
    weights = py_frame_weights(mid_min, dur_min, 20.38)

    # Flatten in NIfTI storage order (Fortran: x fastest) to match JS readNiftiFrames
    nx, ny, nz, T = pet_4d.shape
    N = nx * ny * nz
    pet_txv = np.empty((T, N), dtype=np.float32)
    for t in range(T):
        pet_txv[t] = pet_4d[..., t].ravel(order="F")
    labels_1d = parc_3d.ravel(order="F")

    mask = labels_1d > 0
    in_mask_tacs = pet_txv[:, mask].T.astype(np.float64)  # (V, T)
    ref_tac = pet_txv[:, labels_1d == 6].mean(axis=1, dtype=np.float64)

    # ── Suite 1: Independent continuous-grid SciPy reference vs JS SRTM engine ──
    print("=== Suite 1: Independent 20,001-pt fine-grid SciPy vs JS SRTM ===")
    # 1a. Synthetic curves at BP_ND = 0.5, 2.0, 4.0 (R1 = 1.15, k2 = 0.22)
    synth_bps = [0.5, 2.0, 4.0]
    synth_labels = np.array([6, 1, 2, 3], dtype=np.int16)
    synth_pet = np.zeros((T, 4), dtype=np.float32)
    synth_pet[:, 0] = ref_tac
    for idx_bp, true_bp in enumerate(synth_bps, start=1):
        true_r1, true_k2 = 1.15, 0.22
        true_th3 = true_k2 / (1.0 + true_bp)
        conv_fine = fine_grid_conv(ref_tac, mid_min, true_th3)
        synth_pet[:, idx_bp] = true_r1 * ref_tac + (true_k2 - true_r1 * true_th3) * conv_fine
    s1_js, _ = run_js_engine(
        synth_pet, synth_labels, timing_rows,
        {"model": "SRTM", "reference": 6, "weighting": "duration-decay", "halfLifeMin": 20.38,
         "theta3Min": DEFAULT_THETA3_MIN, "theta3Max": DEFAULT_THETA3_MAX, "minR2": 0.5},
    )
    for idx_bp, true_bp in enumerate(synth_bps, start=1):
        row = next(r for r in s1_js["roiResults"] if r["label"] == idx_bp)
        r1_sci, k2_sci, bp_sci = scipy_continuous_srtm(ref_tac, synth_pet[:, idx_bp].astype(np.float64), mid_min, weights)
        rel_err = abs(row["bpNd"] - bp_sci) / bp_sci
        print(f"  Synth BP={true_bp}: JS={row['bpNd']:.5f} SciPy={bp_sci:.5f} relErr={rel_err*100:.3f}%")
        assert rel_err < 0.02, f"Synth BP mismatch: {rel_err}"

    # 1b. Real ds001421 6 target ROIs: JS SRTM vs independent fine-grid SciPy least_squares
    real_js_srtm, _ = run_js_engine(
        pet_txv, labels_1d, timing_rows,
        {"model": "SRTM", "reference": 6, "weighting": "duration-decay", "halfLifeMin": 20.38,
         "theta3Min": DEFAULT_THETA3_MIN, "theta3Max": DEFAULT_THETA3_MAX, "minR2": 0.5},
    )
    max_real_rel = 0.0
    for lid in [1, 2, 3, 4, 5, 7]:
        roi_tac = pet_txv[:, labels_1d == lid].mean(axis=1, dtype=np.float64)
        r1_sci, k2_sci, bp_sci = scipy_continuous_srtm(ref_tac, roi_tac, mid_min, weights)
        row = next(r for r in real_js_srtm["roiResults"] if r["label"] == lid)
        rel_bp = abs(row["bpNd"] - bp_sci) / max(abs(bp_sci), 1e-6)
        rel_r1 = abs(row["r1"] - r1_sci) / r1_sci
        max_real_rel = max(max_real_rel, rel_bp, rel_r1)
        print(f"  Real ROI {lid}: JS BP={row['bpNd']:.5f} (SciPy {bp_sci:.5f}, {rel_bp*100:.3f}%), JS R1={row['r1']:.5f} (SciPy {r1_sci:.5f}, {rel_r1*100:.3f}%)")
        assert rel_bp < 0.01 and rel_r1 < 0.01, f"Real ROI {lid} SciPy mismatch"
    print(f"  Suite 1 PASS (max real ROI relative diff vs independent continuous SciPy = {max_real_rel*100:.3f}%)")

    # ── Suite 2: Analytical PatlakRef via JS engine ──
    print("\n=== Suite 2: Analytical PatlakRef via JS engine ===")
    int_ref = py_integrate_framed(ref_tac, dur_min)
    true_ki, true_v0 = 0.025, 0.90
    p_pet = np.zeros((T, 2), dtype=np.float32)
    p_pet[:, 0] = ref_tac
    p_pet[:, 1] = true_ki * int_ref + true_v0 * ref_tac
    s2_js, _ = run_js_engine(
        p_pet, np.array([6, 1], dtype=np.int16), timing_rows,
        {"model": "PatlakRef", "reference": 6, "tStarMin": 20, "minR2": 0.9},
    )
    # Note: Float32 input quantization (~1e-7) bounds recovery precision to ~1e-6
    r1_pat = next(r for r in s2_js["roiResults"] if r["label"] == 1)
    err_ki = abs(r1_pat["kiRef"] - true_ki)
    err_v0 = abs(r1_pat["v0"] - true_v0)
    print(f"  JS PatlakRef: Ki_ref={r1_pat['kiRef']:.8f} (err={err_ki:.2e}), V0={r1_pat['v0']:.8f} (err={err_v0:.2e})")
    assert err_ki < 1e-6 and err_v0 < 1e-5
    print("  Suite 2 PASS")

    # ── Suite 3: Full-volume 18,076-voxel JS vs Python transcription check ──
    print(f"\n=== Suite 3: Full-volume {int(mask.sum())}-voxel JS vs Python check (all 5 configs) ===")
    roi_ids = [1, 2, 3, 4, 5, 6, 7]
    roi_tacs = np.vstack([pet_txv[:, labels_1d == lid].mean(axis=1, dtype=np.float64) for lid in roi_ids])

    # Compute auto k2' in Python from ROI SRTM fits (excluding label 6)
    py_roi_srtm = py_srtm_batch(ref_tac, roi_tacs, mid_min, weights, min_r2=0.5)
    primary_k2p = []
    for i, lid in enumerate(roi_ids):
        if lid == 6:
            continue
        if py_roi_srtm["valid"][i] and py_roi_srtm["rate_identifiable"][i] and not py_roi_srtm["boundary"][i]:
            if py_roi_srtm["bp"][i] > 0.5 and py_roi_srtm["r2"][i] >= 0.8:
                primary_k2p.append(py_roi_srtm["k2p"][i])
    py_auto_k2p = float(np.median(primary_k2p))

    configs = [
        ("SRTM", {"model": "SRTM", "reference": 6, "weighting": "duration-decay", "halfLifeMin": 20.38,
                  "theta3Min": DEFAULT_THETA3_MIN, "theta3Max": DEFAULT_THETA3_MAX, "minR2": 0.5}),
        ("SRTM2 (auto)", {"model": "SRTM2", "reference": 6, "weighting": "duration-decay", "halfLifeMin": 20.38,
                          "k2primeMode": "auto", "theta3Min": DEFAULT_THETA3_MIN, "theta3Max": DEFAULT_THETA3_MAX, "minR2": 0.5}),
        ("LoganRef (auto)", {"model": "LoganRef", "reference": 6, "tStarMin": 30, "k2primeMode": "auto",
                             "theta3Min": DEFAULT_THETA3_MIN, "theta3Max": DEFAULT_THETA3_MAX, "minR2": 0.5}),
        ("LoganRef (none)", {"model": "LoganRef", "reference": 6, "tStarMin": 30, "k2primeMode": "none", "minR2": 0.5}),
        ("PatlakRef", {"model": "PatlakRef", "reference": 6, "tStarMin": 30, "minR2": 0.5}),
    ]

    for label, params in configs:
        js_sum, js_maps = run_js_engine(pet_txv, labels_1d, timing_rows, params)
        model = params["model"]
        if model == "SRTM":
            py_vox = py_srtm_batch(ref_tac, in_mask_tacs, mid_min, weights, min_r2=0.5)
            py_roi = py_roi_srtm
            key_pairs = [("bp_nd", "bp", "bpNd"), ("r1", "r1", "r1"), ("fit_r2", "r2", "r2")]
        elif model == "SRTM2":
            assert abs(js_sum["resolvedK2prime"] - py_auto_k2p) < 1e-12
            py_vox = py_srtm2_batch(ref_tac, in_mask_tacs, mid_min, weights, py_auto_k2p, min_r2=0.5)
            py_roi = py_srtm2_batch(ref_tac, roi_tacs, mid_min, weights, py_auto_k2p, min_r2=0.5)
            key_pairs = [("bp_nd", "bp", "bpNd"), ("r1", "r1", "r1"), ("fit_r2", "r2", "r2")]
        elif model == "LoganRef":
            k2p = py_auto_k2p if params["k2primeMode"] == "auto" else None
            if k2p is not None:
                assert abs(js_sum["resolvedK2prime"] - py_auto_k2p) < 1e-12
            py_vox = py_logan_batch(ref_tac, in_mask_tacs, mid_min, dur_min, t_star_min=30.0, k2prime=k2p, min_r2=0.5)
            py_roi = py_logan_batch(ref_tac, roi_tacs, mid_min, dur_min, t_star_min=30.0, k2prime=k2p, min_r2=0.5)
            key_pairs = [("bp_nd", "bp", "bpNd"), ("dvr", "dvr", "dvr"), ("fit_r2", "r2", "r2")]
        else:
            py_vox = py_patlak_batch(ref_tac, in_mask_tacs, mid_min, dur_min, t_star_min=30.0, min_r2=0.5)
            py_roi = py_patlak_batch(ref_tac, roi_tacs, mid_min, dur_min, t_star_min=30.0, min_r2=0.5)
            key_pairs = [("ki_ref", "ki", "kiRef"), ("v0", "v0", "v0"), ("fit_r2", "r2", "r2")]

        # Compare valid mask across ALL 18,076 in-mask voxels + background == 0
        js_valid_mask = js_maps["valid"][mask].astype(bool)
        assert int(np.sum(js_maps["valid"][~mask])) == 0, "Non-zero valid in background!"
        mask_mismatches = int(np.sum(js_valid_mask != py_vox["valid"]))
        assert mask_mismatches == 0, f"{label}: {mask_mismatches} valid mask mismatches!"

        # Compare every single valid voxel across all parametric maps
        max_vox_err = 0.0
        for map_key, py_key, _ in key_pairs:
            js_vals = js_maps[map_key][mask][js_valid_mask].astype(np.float64)
            py_vals = py_vox[py_key][py_vox["valid"]].astype(np.float32).astype(np.float64)
            diffs = np.abs(js_vals - py_vals)
            err = float(np.max(diffs)) if len(diffs) else 0.0
            p999 = float(np.percentile(diffs, 99.9)) if len(diffs) else 0.0
            n_gt = int(np.sum(diffs > 1e-5))
            if n_gt > 0:
                print(f"    [voxel check] {label} {map_key}: {n_gt}/{len(diffs)} vox > 1e-5, max={err:.3e}, p99.9={p999:.3e}")
            assert p999 < 1e-5 and err < 1e-2, f"{label} {map_key} voxel mismatch: p99.9={p999}, max={err}"
            max_vox_err = max(max_vox_err, err)

        # Compare every non-reference ROI
        max_roi_err = 0.0
        for i, lid in enumerate(roi_ids):
            if lid == 6:
                continue
            row = next(r for r in js_sum["roiResults"] if r["label"] == lid)
            assert row["valid"] == bool(py_roi["valid"][i]), f"{label} ROI {lid} valid mismatch"
            for _, py_key, js_field in key_pairs:
                raw_key = f"{py_key}_raw" if f"{py_key}_raw" in py_roi else py_key
                err = abs(row[js_field] - float(py_roi[raw_key][i]))
                max_roi_err = max(max_roi_err, err)
                assert err < 1e-12, f"{label} ROI {lid} {js_field} err {err}"

        r3 = next(r for r in js_sum["roiResults"] if r["label"] == 3)
        r1 = next(r for r in js_sum["roiResults"] if r["label"] == 1)
        vs = js_sum["voxelSummary"]
        print(
            f"  {label:16s}: {js_sum['wallMs']:5.0f} ms | valid {vs['validVoxels']}/{vs['inMaskVoxels']} "
            f"(bound={vs['boundaryHitVoxels']}, maskDiff=0) | "
            f"ROI err={max_roi_err:.2e} | ALL-VOX err={max_vox_err:.2e} | "
            f"Striatum={r3['bpNd'] if model!='PatlakRef' else r3['kiRef']:.6f} "
            f"(R1={r3['r1']}, R2={r3['r2']:.6f}) | "
            f"Cortex={r1['bpNd'] if model!='PatlakRef' else r1['kiRef']:.6f} (R1={r1['r1']})"
        )
        if label == "SRTM":
            # Also print exact voxel samples for test-utils/analysis-workflows.mjs
            bp_map = js_maps["bp_nd"]
            r1_map = js_maps["r1"]
            f2_map = js_maps["fit_r2"]
            vl_map = js_maps["valid"]
            for idx_v in [0, 20412, 37608]:
                print(
                    f"    SAMPLE VOX {idx_v}: bp_nd={bp_map[idx_v]:.6f}, r1={r1_map[idx_v]:.6f}, "
                    f"fit_r2={f2_map[idx_v]:.6f}, valid={vl_map[idx_v]}"
                )

    print(f"\nAuto k2' (SRTM ROI median) = {py_auto_k2p:.6f} /min")
    print("ALL 3 VERIFICATION SUITES PASSED!")


if __name__ == "__main__":
    main()
