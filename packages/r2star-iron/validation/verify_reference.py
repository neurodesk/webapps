#!/usr/bin/env python3
"""Container-oracle parity verifier for @neurodesk/r2star-iron.

Runs the real JavaScript @neurodesk/r2star-iron package on the pinned 3T abdomen
(Zenodo 4762501) and 3T FeCl3/NiCl2 phantom (Zenodo 10868361) NIfTIs, then compares
all five fitting models and six LIC calibrations against an independent Python oracle
inside the pinned python@sha256 container (numpy==2.2.4, scipy==1.15.2, nibabel==5.3.2).

Gates:
  1. mono_exp   vs multi-start analytic-Jacobian scipy.optimize.least_squares (TRF)
  2. sqexp      vs SciPy TRF + seeded N=2000 noncentral-chi Monte Carlo (voxelwise Feng 2013 adaptation)
  3. offset     vs SciPy TRF + truncation (safe He 2013-inspired R^2 truncation) exact echo & rate parity
  4. wls_loglin vs independent centered WLS (including both bounds) + all 6 LIC calibrations
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

PYTHON_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
HF_COMMIT = "5c077a639d649198db711ae2a51fc4f00b8417e5"
HF_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/r2star-iron/examples"
EXPECTED_SHA256 = {
    "abdomen_inphase_3t_12echo.nii.gz": "2900574d06af65b0caaa695d104550707388c12eb5ace602dda9e3bed6ede62c",
    "iron_fecl3_vials_3t_11echo.nii.gz": "6624fcc282f635d716a75936b2fca159718377839c648206e28f499c83c6fa3a",
}
ABDOMEN_TES_MS = [4.61, 9.22, 13.83, 18.44, 23.05, 27.66, 32.27, 36.88, 41.49, 46.1, 50.71, 55.32]
PHANTOM_TES_MS = [4.0, 6.0, 8.0, 10.0, 12.0, 14.0, 16.0, 18.0, 20.0, 22.0, 24.0]
R2_MAX_S1 = 2000.0

ORACLE_SCRIPT = r'''
import json, math, sys
from pathlib import Path
import numpy as np
import nibabel as nib
from scipy.optimize import least_squares

R2_MAX = 2000.0
IRON_MOLAR_MASS = 55.845
MG_TO_UMOL = 1000.0 / IRON_MOLAR_MASS

def load_nii(path):
    img = nib.load(str(path))
    arr = np.asarray(img.dataobj, dtype=np.float64)
    voxel_vol = abs(float(np.linalg.det(img.affine[:3, :3])))
    return arr, voxel_vol

def stratified_indices(arr4d, mask_pct, n_samples):
    te1 = arr4d[:, :, :, 0]
    p99 = float(np.percentile(te1[te1 > 0], 99))
    thr = (mask_pct / 100.0) * p99
    # Flatten in NIfTI x-fastest order to match JS indexing
    flat_te1 = te1.reshape(-1, order="F")
    eligible = np.where((flat_te1 > thr) & (flat_te1 > 0))[0]
    order = np.argsort(flat_te1[eligible], kind="mergesort")
    sorted_idx = eligible[order]
    picks = np.linspace(0, len(sorted_idx) - 1, n_samples, dtype=int)
    return sorted_idx[picks].tolist()

def trf_mono(t, y, r2_max=R2_MAX):
    scale = float(np.max(y))
    if scale <= 0:
        return 0.0, 0.0, 0.0
    yn = y / scale
    best = (float(np.dot(yn - yn.mean(), yn - yn.mean())), 0.0, float(max(0.0, yn.mean())))
    # Multi-start seeds across log-spaced R2*
    starts = [5.0, 120.0, r2_max * 0.999]
    def res(p):
        return p[0] * np.exp(-p[1] * t) - yn
    def jac(p):
        e = np.exp(-p[1] * t)
        return np.column_stack([e, -p[0] * t * e])
    for r0 in starts:
        e0 = np.exp(-r0 * t)
        s0_0 = max(1e-6, float(np.dot(yn, e0) / np.dot(e0, e0)))
        s0_hi = max(1e4, s0_0 * 20.0)
        sol = least_squares(res, [min(s0_0, s0_hi * 0.5), r0], jac=jac,
                            bounds=([0.0, 0.0], [s0_hi, r2_max]), method="trf",
                            ftol=1e-15, xtol=1e-15, gtol=1e-15, max_nfev=400)
        sse = float(np.dot(sol.fun, sol.fun))
        if sse < best[0] - 1e-15 * float(np.dot(yn, yn)):
            best = (sse, float(sol.x[1]), float(sol.x[0]))
    return best[1], best[2] * scale, best[0] * (scale ** 2)

def trf_offset(t, y, r2_max=R2_MAX):
    scale = float(np.max(y))
    if scale <= 0:
        return 0.0, 0.0, 0.0, 0.0
    yn = y / scale
    best = (float(np.dot(yn - yn.mean(), yn - yn.mean())), 0.0, float(max(0.0, yn.mean())), 0.0)
    starts = [5.0, 120.0, r2_max * 0.999]
    def res(p):
        return p[0] * np.exp(-p[1] * t) + p[2] - yn
    def jac(p):
        e = np.exp(-p[1] * t)
        return np.column_stack([e, -p[0] * t * e, np.ones_like(t)])
    for r0 in starts:
        c0 = float(max(0.0, min(yn[-1], 0.9)))
        s0_0 = max(1e-4, float((yn[0] - c0) * np.exp(r0 * t[0])))
        sol = least_squares(res, [s0_0, r0, c0], jac=jac,
                            bounds=([0.0, 0.0, 0.0], [np.inf, r2_max, 2.0]), method="trf",
                            ftol=1e-15, xtol=1e-15, gtol=1e-15, max_nfev=500)
        sse = float(np.dot(sol.fun, sol.fun))
        if sse < best[0] - 1e-15 * float(np.dot(yn, yn)) and sol.x[0] > 1e-12:
            best = (sse, float(sol.x[1]), float(sol.x[0]), float(sol.x[2]))
    return best[1], best[2] * scale, best[3] * scale, best[0] * (scale ** 2)

def trf_sqexp(t, y, r2_max=R2_MAX):
    scale = float(np.max(y))
    if scale <= 0:
        return 0.0, 0.0, 0.0, 0.0
    z = (y / scale) ** 2
    best = (float(np.dot(z - z.mean(), z - z.mean())), 0.0, float(max(0.0, z.mean())), 0.0)
    starts = [5.0, 120.0, r2_max * 0.999]
    def res(p):
        return p[0] * np.exp(-2.0 * p[1] * t) + p[2] - z
    def jac(p):
        e = np.exp(-2.0 * p[1] * t)
        return np.column_stack([e, -2.0 * p[0] * t * e, np.ones_like(t)])
    for r0 in starts:
        eta0 = float(max(0.0, min(z[-1], 0.9)))
        a0 = max(1e-4, float((z[0] - eta0) * np.exp(2.0 * r0 * t[0])))
        sol = least_squares(res, [a0, r0, eta0], jac=jac,
                            bounds=([0.0, 0.0, 0.0], [np.inf, r2_max, 2.0]), method="trf",
                            ftol=1e-15, xtol=1e-15, gtol=1e-15, max_nfev=600)
        sse = float(np.dot(sol.fun, sol.fun))
        if sse < best[0] - 1e-15 * float(np.dot(z, z)) and sol.x[0] > 1e-12:
            best = (sse, float(sol.x[1]), float(sol.x[0]), float(sol.x[2]))
    return best[1], math.sqrt(max(0.0, best[2])) * scale, math.sqrt(max(0.0, best[3])) * scale, best[0] * (scale ** 4)

def signal_r2(t, y, r2s, s0, nf, mode):
    if mode == "sqexp":
        pred = np.sqrt(np.maximum(0.0, (s0 ** 2) * np.exp(-2.0 * r2s * t) + (nf ** 2)))
    elif mode == "offset":
        pred = s0 * np.exp(-r2s * t) + nf
    else:
        pred = s0 * np.exp(-r2s * t)
    sse = float(np.sum((y - pred) ** 2))
    sst = float(np.sum((y - np.mean(y)) ** 2))
    if sst <= 0:
        return 1.0 if sse <= 1e-24 else 0.0
    return 1.0 - sse / sst

def py_truncation(t, y, r2_target=0.995, min_echoes=3, r2_max=R2_MAX):
    r_full, s0_full, _ = trf_mono(t, y, r2_max)
    r2_full = signal_r2(t, y, r_full, s0_full, 0.0, "mono_exp")
    n = len(t)
    if r2_full >= r2_target or y[-1] >= 0.5 * y[0]:
        return r_full, s0_full, r2_full, n, False
    for k in range(n - 1, max(3, min_echoes) - 1, -1):
        rk, s0k, _ = trf_mono(t[:k], y[:k], r2_max)
        r2k = signal_r2(t[:k], y[:k], rk, s0k, 0.0, "mono_exp")
        if r2k >= r2_target:
            return rk, s0k, r2k, k, True
    return r_full, s0_full, r2_full, n, False

def py_wls(t, y, r2_max=R2_MAX):
    pos = y > 0
    if int(np.sum(pos)) < 2:
        return None
    tp, yp = t[pos], y[pos]
    w = yp * yp
    ly = np.log(yp)
    sw = float(np.sum(w))
    tm = float(np.sum(w * tp) / sw)
    lm = float(np.sum(w * ly) / sw)
    dt = tp - tm
    st2 = float(np.sum(w * dt * dt))
    tspan = float(tp.max() - tp.min())
    if st2 <= 1e-18 * sw * tspan * tspan:
        return None
    r2s = -float(np.sum(w * dt * (ly - lm)) / st2)
    r2s = max(0.0, min(r2_max, r2s))
    inter = float(np.sum(w * (ly + r2s * tp)) / sw)
    return r2s, math.exp(inter)

def py_lic(r2s, cal):
    if cal == "hernando_2023_15t": return max(0.0, -0.16 + 0.02603 * r2s)
    if cal == "hernando_2023_289t": return max(0.0, -0.03 + 0.014 * r2s)
    if cal == "hernando_2023_30t": return max(0.0, -0.03 + 0.01349 * r2s)
    if cal == "wood_2005_15t": return 0.0254 * r2s + 0.202
    if cal == "hankins_2009_15t": return max(0.0, 0.028 * r2s - 0.45)
    if cal == "garbowski_2014_15t": return 31.94 * ((r2s / 1000.0) ** 1.014)
    raise ValueError(cal)

mode = sys.argv[1]
if mode == "sample":
    abd_path, ph_path = sys.argv[2], sys.argv[3]
    abd, abd_vvol = load_nii(abd_path)
    ph, ph_vvol = load_nii(ph_path)
    abd_idx = stratified_indices(abd, 8.0, 300)
    ph_idx = stratified_indices(ph, 8.0, 200)
    # 5 high-iron vial core curves + 1 water-bath ROI (81 voxels around (30, 50))
    vial_centers = [("vial_81", (91, 89)), ("vial_155", (46, 91)), ("vial_235", (33, 47)), ("vial_305", (54, 69)), ("vial_380", (80, 68))]
    vials = {}
    for name, (cx, cy) in vial_centers:
        # arr is (X=col, Y=row, Z=1, E)
        patch = ph[cx-2:cx+3, cy-2:cy+3, 0, :]
        vials[name] = patch.mean(axis=(0, 1)).tolist()
    water_bath = ph[32:41, 28:37, 0, :].reshape(-1, ph.shape[-1]).tolist() # 81 pure water-bath voxels
    print(json.dumps({
        "abdomen_voxel_vol_mm3": abd_vvol,
        "phantom_voxel_vol_mm3": ph_vvol,
        "abdomen_indices": abd_idx,
        "phantom_indices": ph_idx,
        "vial_curves": vials,
        "water_bath_curves": water_bath,
    }))
elif mode == "verify":
    js_data = json.loads(Path(sys.argv[2]).read_text())
    abd, _ = load_nii(sys.argv[3])
    ph, _ = load_nii(sys.argv[4])
    t_abd = np.array(js_data["abdomen_tes_ms"], dtype=np.float64) / 1000.0
    t_ph = np.array(js_data["phantom_tes_ms"], dtype=np.float64) / 1000.0
    abd_flat = abd.reshape(-1, abd.shape[-1], order="F")
    ph_flat = ph.reshape(-1, ph.shape[-1], order="F")

    report = {}

    def compare_model(model_name, fit_fn):
        max_dr, max_rel_dr, max_rel_sse, max_dr2 = 0.0, 0.0, 0.0, 0.0
        n_checked, n_interior, n_degenerate = 0, 0, 0
        examples_out = []
        for ds_name, flat, t, indices, js_fits in [
            ("abdomen", abd_flat, t_abd, js_data["abdomen_indices"], js_data["sampled"][model_name]["abdomen"]),
            ("phantom", ph_flat, t_ph, js_data["phantom_indices"], js_data["sampled"][model_name]["phantom"]),
        ]:
            for idx, jf in zip(indices, js_fits):
                y = flat[idx]
                n_checked += 1
                if model_name == "mono_exp":
                    pr, ps0, psse = fit_fn(t, y)
                    pnf = 0.0
                else:
                    pr, ps0, pnf, psse = fit_fn(t, y)
                pr2 = signal_r2(t, y, pr, ps0, pnf, model_name)
                jr, js0, jnf, jr2 = jf["r2star"], jf["s0"], jf["noiseFloor"], jf["r2"]
                # Evaluate JS objective in exact same space
                if model_name == "sqexp":
                    jsse = float(np.sum(((js0**2) * np.exp(-2.0 * jr * t) + (jnf**2) - y**2) ** 2))
                    yy = float(np.sum(y ** 4))
                elif model_name == "offset":
                    jsse = float(np.sum((js0 * np.exp(-jr * t) + jnf - y) ** 2))
                    yy = float(np.sum(y ** 2))
                else:
                    jsse = float(np.sum((js0 * np.exp(-jr * t) - y) ** 2))
                    yy = float(np.sum(y ** 2))
                rel_sse = abs(jsse - psse) / max(psse, 1e-12 * yy)
                js_worse_rel_sse = max(0.0, (jsse - psse) / max(psse, 1e-12 * yy))
                if js_worse_rel_sse > max_rel_sse:
                    max_rel_sse = js_worse_rel_sse
                # Interior non-degenerate check (both strictly inside (0, r2_max*(1-1e-4)) and non-first-echo-dominated)
                is_int = (jr > 1e-6 and pr > 1e-6 and jr < R2_MAX * (1 - 1e-4) and pr < R2_MAX * (1 - 1e-4)
                          and jr * t[0] <= math.log(50) and pr * t[0] <= math.log(50))
                if is_int:
                    if rel_sse > max_rel_sse:
                        max_rel_sse = rel_sse
                    n_interior += 1
                    dr = abs(jr - pr)
                    rel_dr = dr / max(pr, 1.0)
                    dr2 = abs(jr2 - pr2)
                    if dr > max_dr: max_dr = dr
                    if rel_dr > max_rel_dr: max_rel_dr = rel_dr
                    if dr2 > max_dr2: max_dr2 = dr2
                    if len(examples_out) < 12 and n_interior % 30 == 1:
                        examples_out.append({
                            "dataset": ds_name, "voxel": idx, "te_ms": (t * 1000.0).tolist(),
                            "signal": y.tolist(), "scipy_r2star": pr, "scipy_s0": ps0,
                            "scipy_noise_floor": pnf, "scipy_r2": pr2,
                        })
                else:
                    n_degenerate += 1
        return {
            "checked": n_checked,
            "interior": n_interior,
            "degenerate_or_bound": n_degenerate,
            "max_abs_dr2star_s1": max_dr,
            "max_rel_dr2star": max_rel_dr,
            "max_rel_dsse": max_rel_sse,
            "max_abs_dr2": max_dr2,
            "fixture_curves": examples_out,
        }

    report["gate1_mono_exp"] = compare_model("mono_exp", trf_mono)
    report["gate2_sqexp"] = compare_model("sqexp", trf_sqexp)
    report["gate3_offset"] = compare_model("offset", trf_offset)

    # Gate 3b: Truncation parity on sampled voxels + 5 vials + 81 water-bath voxels
    trunc_echo_mismatches = 0
    trunc_max_dr = 0.0
    trunc_total = 0
    for flat, t, indices, js_fits in [
        (abd_flat, t_abd, js_data["abdomen_indices"], js_data["sampled"]["truncation"]["abdomen"]),
        (ph_flat, t_ph, js_data["phantom_indices"], js_data["sampled"]["truncation"]["phantom"]),
    ]:
        for idx, jf in zip(indices, js_fits):
            y = flat[idx]
            pr, ps0, pr2, pk, _ = py_truncation(t, y)
            trunc_total += 1
            if pk != jf["echoesUsed"]:
                trunc_echo_mismatches += 1
            if jf["r2star"] > 1e-6 and pr > 1e-6 and jf["r2star"] < R2_MAX * (1 - 1e-4):
                trunc_max_dr = max(trunc_max_dr, abs(jf["r2star"] - pr))

    vial_report = {}
    for name, curve in js_data["vial_curves"].items():
        y = np.array(curve, dtype=np.float64)
        pr_m, _, _ = trf_mono(t_ph, y)
        pr_sq, _, pnf_sq, _ = trf_sqexp(t_ph, y)
        pr_off, _, pnf_off, _ = trf_offset(t_ph, y)
        pr_tr, _, pr2_tr, pk_tr, _ = py_truncation(t_ph, y)
        jv = js_data["vials"][name]
        if pk_tr != jv["truncation"]["echoesUsed"]:
            trunc_echo_mismatches += 1
        trunc_max_dr = max(trunc_max_dr, abs(jv["truncation"]["r2star"] - pr_tr))
        vial_report[name] = {
            "curve": curve,
            "scipy_mono": pr_m, "js_mono": jv["mono_exp"]["r2star"],
            "scipy_sqexp": pr_sq, "js_sqexp": jv["sqexp"]["r2star"],
            "scipy_offset": pr_off, "js_offset": jv["offset"]["r2star"],
            "scipy_trunc": pr_tr, "js_trunc": jv["truncation"]["r2star"],
            "trunc_echoes": pk_tr,
        }

    # Water bath slow-decay safeguard check
    wb_echoes = [jf["echoesUsed"] for jf in js_data["water_bath_truncation"]]
    report["gate3_truncation"] = {
        "checked": trunc_total,
        "echo_count_mismatches": trunc_echo_mismatches,
        "max_abs_dr2star_s1": trunc_max_dr,
        "water_bath_voxels": len(wb_echoes),
        "water_bath_all_kept_11_echoes": all(k == 11 for k in wb_echoes),
        "vials": vial_report,
    }

    # Gate 4a: Centered WLS parity (including clamped bounds)
    wls_max_dr, wls_max_rel_s0, wls_checked = 0.0, 0.0, 0
    for flat, t, indices, js_fits in [
        (abd_flat, t_abd, js_data["abdomen_indices"], js_data["sampled"]["wls_loglin"]["abdomen"]),
        (ph_flat, t_ph, js_data["phantom_indices"], js_data["sampled"]["wls_loglin"]["phantom"]),
    ]:
        for idx, jf in zip(indices, js_fits):
            y = flat[idx]
            pw = py_wls(t, y)
            if pw is None:
                continue
            wls_checked += 1
            pr, ps0 = pw
            wls_max_dr = max(wls_max_dr, abs(jf["r2star"] - pr))
            wls_max_rel_s0 = max(wls_max_rel_s0, abs(jf["s0"] - ps0) / max(ps0, 1.0))

    # Gate 4b: All 6 LIC calibrations
    lic_max_err = 0.0
    lic_checks = []
    for cal, rows in js_data["lic_checks"].items():
        for row in rows:
            expected_mg = py_lic(row["r2star"], cal)
            expected_umol = expected_mg * MG_TO_UMOL
            lic_max_err = max(lic_max_err, abs(row["mg"] - expected_mg), abs(row["umol"] - expected_umol) / MG_TO_UMOL)
            lic_checks.append({"cal": cal, "r2star": row["r2star"], "mg": expected_mg, "umol": expected_umol})

    report["gate4_wls_and_lic"] = {
        "wls_checked": wls_checked,
        "wls_max_abs_dr2star_s1": wls_max_dr,
        "wls_max_rel_ds0": wls_max_rel_s0,
        "lic_max_abs_err_mg_g": lic_max_err,
        "lic_reference_points": lic_checks,
    }

    # Gate 2b: Seeded N=2000 noncentral-chi Monte Carlo (voxelwise adaptation of Feng 2013)
    # Compare JS Monte Carlo output (generated from the same synthetic curves)
    mc_out = {}
    for key, cell in js_data["monte_carlo"].items():
        r_true = cell["r2_true"]
        for m in ("mono_exp", "sqexp", "offset"):
            vals = np.array(cell[m], dtype=np.float64)
            mean_val = float(np.mean(vals))
            se_val = float(np.std(vals, ddof=1) / math.sqrt(len(vals)))
            bias_pct = 100.0 * (mean_val - r_true) / r_true
            ci95_pct = 100.0 * (1.96 * se_val) / r_true
            mc_out.setdefault(key, {})[m] = {
                "mean_s1": mean_val, "bias_pct": bias_pct, "ci95_pct": ci95_pct
            }
    report["gate2_monte_carlo_feng2013_adaptation"] = mc_out

    # Non-monotonic sqexp signal-space R^2 reference + WLS upper-clamp S0 reference
    nonmono_t = np.array([4, 6, 8, 10, 12, 14], dtype=np.float64) / 1000.0
    nonmono_y = np.array([400.0, 220.0, 140.0, 90.0, 110.0, 130.0], dtype=np.float64)
    nm_r, nm_s0, nm_nf, _ = trf_sqexp(nonmono_t, nonmono_y)
    nm_r2 = signal_r2(nonmono_t, nonmono_y, nm_r, nm_s0, nm_nf, "sqexp")
    clamp_t = np.array([4, 8, 12], dtype=np.float64) / 1000.0
    clamp_y = np.array([100.0, 1e-6, 0.0], dtype=np.float64)
    cl_r, cl_s0 = py_wls(clamp_t, clamp_y)
    report["edge_references"] = {
        "nonmonotonic_sqexp": {
            "te_ms": (nonmono_t * 1000.0).tolist(), "signal": nonmono_y.tolist(),
            "r2star": nm_r, "s0": nm_s0, "noise_floor": nm_nf, "signal_space_r2": nm_r2,
        },
        "wls_upper_clamp": {
            "te_ms": (clamp_t * 1000.0).tolist(), "signal": clamp_y.tolist(),
            "r2star": cl_r, "s0": cl_s0,
        },
    }

    print(json.dumps(report, indent=2))
'''


def run_container_python(work_dir: Path, args: list[str]) -> str:
    cmd = [
        "docker", "run", "--rm", "-i",
        "-v", f"{work_dir}:/work",
        PYTHON_IMAGE,
        "bash", "-lc",
        f"PYTHONPATH=/work/pydeps python3 /work/oracle_inner.py {' '.join(args)}",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return res.stdout


def ensure_example_files(work_dir: Path) -> tuple[Path, Path]:
    import urllib.request
    prep = work_dir / "prepared"
    prep.mkdir(parents=True, exist_ok=True)
    paths = []
    for fname, expected_sha in EXPECTED_SHA256.items():
        p = prep / fname
        if not p.exists():
            urllib.request.urlretrieve(f"{HF_BASE}/{fname}", p)
        actual_sha = hashlib.sha256(p.read_bytes()).hexdigest()
        if actual_sha != expected_sha:
            raise ValueError(f"SHA-256 mismatch for {fname}: got {actual_sha}, expected {expected_sha}")
        paths.append(p)
    return paths[0], paths[1]


def ensure_pydeps(work_dir: Path) -> None:
    pydeps = work_dir / "pydeps"
    if (pydeps / "scipy").exists() and (pydeps / "nibabel").exists():
        return
    pydeps.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "docker", "run", "--rm", "-i",
            "-v", f"{work_dir}:/work",
            PYTHON_IMAGE,
            "bash", "-lc",
            "pip install --quiet --target /work/pydeps numpy==2.2.4 scipy==1.15.2 nibabel==5.3.2",
        ],
        check=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify @neurodesk/r2star-iron against pinned Python/SciPy container")
    parser.add_argument("--work-dir", type=Path, required=True, help="Directory for cached NIfTIs and pinned pydeps")
    parser.add_argument("--write-fixture", type=Path, default=None, help="Optional path to emit frozen offline JSON fixture")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[3]
    work_dir = args.work_dir.resolve()
    ensure_pydeps(work_dir)
    abdomen_nii, phantom_nii = ensure_example_files(work_dir)

    (work_dir / "oracle_inner.py").write_text(ORACLE_SCRIPT)

    # Step 1: deterministic voxel sampling from the pinned container
    sample_json = run_container_python(
        work_dir,
        ["sample", f"/work/prepared/{abdomen_nii.name}", f"/work/prepared/{phantom_nii.name}"],
    )
    sample_info = json.loads(sample_json)
    (work_dir / "sample_info.json").write_text(json.dumps(sample_info))

    # Step 2: run real JS @neurodesk/r2star-iron on full volumes, sampled voxels, vials, water bath, LIC, and seeded Monte Carlo
    js_runner = work_dir / "run_js_oracle.mjs"
    js_runner.write_text(f"""
import {{ readFileSync, writeFileSync }} from "node:fs";
import {{ gunzipSync }} from "node:zlib";
import {{
  analyzeR2Star,
  buildVarProGrid,
  computeLicMgPerG,
  computeSignalSpaceR2,
  fitTruncationCurve,
  fitVarProCurve,
  fitWlsLogLinCurve,
  licMgToUmol,
  LIC_CALIBRATION_IDS,
}} from "{(repo_root / 'packages/r2star-iron/src/index.js').as_posix()}";

function readNiiInt16(path) {{
  const buf = gunzipSync(readFileSync(path));
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const le = dv.getInt32(0, true) === 348;
  const nx = dv.getInt16(42, le);
  const ny = dv.getInt16(44, le);
  const nz = dv.getInt16(46, le);
  const nt = dv.getInt16(48, le);
  const off = Math.trunc(dv.getFloat32(108, le));
  const n = nx * ny * nz * nt;
  const data = new Float64Array(n);
  for (let i = 0; i < n; i += 1) data[i] = dv.getInt16(off + i * 2, le);
  return {{ dims: [nx, ny, nz], frames: nt, data }};
}}

// Deterministic Mulberry32 + Box-Muller Gaussian PRNG for N=2000 noncentral-chi Monte Carlo
function mulberry32(seed) {{
  let a = seed >>> 0;
  return () => {{
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }};
}}
function makeNormal(rng) {{
  let spare = null;
  return () => {{
    if (spare !== null) {{ const v = spare; spare = null; return v; }}
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }};
}}

const sample = JSON.parse(readFileSync("{work_dir.as_posix()}/sample_info.json", "utf8"));
const abd = readNiiInt16("{abdomen_nii.as_posix()}");
const ph = readNiiInt16("{phantom_nii.as_posix()}");
const abdTes = {json.dumps(ABDOMEN_TES_MS)};
const phTes = {json.dumps(PHANTOM_TES_MS)};
const tAbd = Float64Array.from(abdTes, (x) => x / 1000);
const tPh = Float64Array.from(phTes, (x) => x / 1000);
const grid = buildVarProGrid({R2_MAX_S1});

// Full-volume example analyses
const fullExamples = {{}};
for (const model of ["mono_exp", "sqexp", "offset", "truncation", "wls_loglin"]) {{
  const resAbd = analyzeR2Star({{
    data: abd.data, dims: abd.dims, frames: abd.frames,
    voxelVolumeMm3: sample.abdomen_voxel_vol_mm3, echoTimesMs: abdTes,
    model, licCalibration: "none", maskThresholdPct: 8, r2MaxS1: {R2_MAX_S1},
  }});
  const resPh = analyzeR2Star({{
    data: ph.data, dims: ph.dims, frames: ph.frames,
    voxelVolumeMm3: sample.phantom_voxel_vol_mm3, echoTimesMs: phTes,
    model, licCalibration: "none", maskThresholdPct: 8, r2MaxS1: {R2_MAX_S1},
  }});
  fullExamples[model] = {{
    abdomen: {{
      counts: resAbd.counts,
      r2starMedian: resAbd.wholeSummary.r2starS1.median,
      r2starIqr: resAbd.wholeSummary.r2starS1.iqr,
      t2starMedian: resAbd.wholeSummary.t2starMs.median,
      fitR2Median: resAbd.wholeSummary.fitR2.median,
      validVolumeMl: resAbd.wholeSummary.validVolumeMl,
    }},
    phantom: {{
      counts: resPh.counts,
      r2starMedian: resPh.wholeSummary.r2starS1.median,
      r2starIqr: resPh.wholeSummary.r2starS1.iqr,
      t2starMedian: resPh.wholeSummary.t2starMs.median,
      fitR2Median: resPh.wholeSummary.fitR2.median,
      validVolumeMl: resPh.wholeSummary.validVolumeMl,
    }},
  }};
}}

function extractCurve(vol, idx) {{
  const vs = vol.dims[0] * vol.dims[1] * vol.dims[2];
  const y = new Float64Array(vol.frames);
  for (let e = 0; e < vol.frames; e += 1) y[e] = vol.data[e * vs + idx];
  return y;
}}

const sampled = {{}};
for (const model of ["mono_exp", "sqexp", "offset", "truncation", "wls_loglin"]) {{
  sampled[model] = {{ abdomen: [], phantom: [] }};
  for (const [key, vol, t, indices] of [
    ["abdomen", abd, tAbd, sample.abdomen_indices],
    ["phantom", ph, tPh, sample.phantom_indices],
  ]) {{
    for (const idx of indices) {{
      const y = extractCurve(vol, idx);
      if (model === "wls_loglin") {{
        const f = fitWlsLogLinCurve(t, y, t.length, {R2_MAX_S1});
        sampled[model][key].push(f ?? {{ r2star: NaN, s0: NaN, noiseFloor: 0, r2: NaN }});
      }} else if (model === "truncation") {{
        const f = fitTruncationCurve(t, y, t.length, {R2_MAX_S1}, grid, 0.995, 3);
        sampled[model][key].push(f);
      }} else {{
        const f = fitVarProCurve(t, y, t.length, model, {R2_MAX_S1}, grid);
        const r2 = computeSignalSpaceR2(t, y, t.length, f, model);
        sampled[model][key].push({{ ...f, r2 }});
      }}
    }}
  }}
}}

// Vials & water bath
const vials = {{}};
for (const [name, curve] of Object.entries(sample.vial_curves)) {{
  const y = Float64Array.from(curve);
  vials[name] = {{
    mono_exp: fitVarProCurve(tPh, y, tPh.length, "mono_exp", {R2_MAX_S1}, grid),
    sqexp: fitVarProCurve(tPh, y, tPh.length, "sqexp", {R2_MAX_S1}, grid),
    offset: fitVarProCurve(tPh, y, tPh.length, "offset", {R2_MAX_S1}, grid),
    truncation: fitTruncationCurve(tPh, y, tPh.length, {R2_MAX_S1}, grid, 0.995, 3),
  }};
}}
const waterBathTruncation = sample.water_bath_curves.map((curve) => {{
  const y = Float64Array.from(curve);
  return fitTruncationCurve(tPh, y, tPh.length, {R2_MAX_S1}, grid, 0.995, 3);
}});

// LIC calibration checks
const licChecks = {{}};
const testRates = [10, 35, 100, 350, 1000, 1800];
for (const cal of LIC_CALIBRATION_IDS) {{
  if (cal === "none") continue;
  licChecks[cal] = testRates.map((r) => {{
    const mg = computeLicMgPerG(r, cal);
    return {{ r2star: r, mg, umol: licMgToUmol(mg) }};
  }});
}}

// Seeded N=2000 noncentral-chi Monte Carlo (voxelwise Feng 2013 adaptation)
const rng = mulberry32(20261219);
const randn = makeNormal(rng);
const mcT = Float64Array.from([2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24], (x) => x / 1000);
const S0 = 500;
const sigma = 15;
const N_TRIALS = 2000;
const monteCarlo = {{}};
const scratch = {{ eBuf: new Float64Array(12), zBuf: new Float64Array(12), gVals: new Float64Array(grid.length) }};
for (const nc of [1, 4, 8]) {{
  for (const rTrue of [50, 200, 400]) {{
    const key = `Nc${{nc}}_R${{rTrue}}`;
    const cell = {{ nc, r2_true: rTrue, mono_exp: [], sqexp: [], offset: [] }};
    const y = new Float64Array(12);
    for (let tr = 0; tr < N_TRIALS; tr += 1) {{
      for (let k = 0; k < 12; k += 1) {{
        const trueSig = S0 * Math.exp(-rTrue * mcT[k]);
        // Noncentral chi with 2*Nc degrees of freedom: sqrt((trueSig + n1)^2 + sum(n_j^2))
        let s2 = (trueSig + sigma * randn()) ** 2;
        for (let d = 1; d < 2 * nc; d += 1) {{
          const nj = sigma * randn();
          s2 += nj * nj;
        }}
        y[k] = Math.sqrt(s2);
      }}
      cell.mono_exp.push(fitVarProCurve(mcT, y, 12, "mono_exp", {R2_MAX_S1}, grid, scratch).r2star);
      cell.sqexp.push(fitVarProCurve(mcT, y, 12, "sqexp", {R2_MAX_S1}, grid, scratch).r2star);
      cell.offset.push(fitVarProCurve(mcT, y, 12, "offset", {R2_MAX_S1}, grid, scratch).r2star);
    }}
    monteCarlo[key] = cell;
  }}
}}

writeFileSync("{work_dir.as_posix()}/js_results.json", JSON.stringify({{
  abdomen_tes_ms: abdTes,
  phantom_tes_ms: phTes,
  abdomen_indices: sample.abdomen_indices,
  phantom_indices: sample.phantom_indices,
  vial_curves: sample.vial_curves,
  full_examples: fullExamples,
  sampled,
  vials,
  water_bath_truncation: waterBathTruncation,
  lic_checks: licChecks,
  monte_carlo: monteCarlo,
}}));
""")
    subprocess.run(["node", str(js_runner)], check=True)
    js_results = json.loads((work_dir / "js_results.json").read_text())

    # Step 3: run container SciPy verification against JS outputs
    verify_json = run_container_python(
        work_dir,
        [
            "verify",
            "/work/js_results.json",
            f"/work/prepared/{abdomen_nii.name}",
            f"/work/prepared/{phantom_nii.name}",
        ],
    )
    report = json.loads(verify_json)

    # Assert all 4 gates!
    g1 = report["gate1_mono_exp"]
    g2 = report["gate2_sqexp"]
    g3o = report["gate3_offset"]
    g3t = report["gate3_truncation"]
    g4 = report["gate4_wls_and_lic"]
    mc = report["gate2_monte_carlo_feng2013_adaptation"]

    assert g1["max_rel_dsse"] < 1e-12, f"Gate 1 rel SSE failed: {g1}"
    assert g1["max_abs_dr2star_s1"] < 1e-3 and g1["max_rel_dr2star"] < 1e-5, f"Gate 1 R2* failed: {g1}"
    assert g1["max_abs_dr2"] < 1e-10, f"Gate 1 R2 failed: {g1}"

    assert g2["max_rel_dsse"] < 1e-12, f"Gate 2 rel SSE failed: {g2}"
    assert g2["max_abs_dr2star_s1"] < 2e-3 and g2["max_rel_dr2star"] < 1e-5, f"Gate 2 R2* failed: {g2}"
    assert g2["max_abs_dr2"] < 1e-7, f"Gate 2 R2 failed: {g2}"

    for nc in (1, 4, 8):
        cell = mc[f"Nc{nc}_R400"]
        assert abs(cell["sqexp"]["bias_pct"]) < 6.0, f"Gate 2 MC sqexp bias failed for Nc={nc}: {cell}"
        assert cell["mono_exp"]["bias_pct"] <= -10.0, f"Gate 2 MC mono underestimate check failed for Nc={nc}: {cell}"
        assert cell["offset"]["bias_pct"] >= 15.0, f"Gate 2 MC offset overestimate check failed for Nc={nc}: {cell}"

    assert g3o["max_rel_dsse"] < 1e-10, f"Gate 3 offset rel SSE failed: {g3o}"
    assert g3o["max_abs_dr2star_s1"] < 2e-3 and g3o["max_rel_dr2star"] < 1e-5, f"Gate 3 offset R2* failed: {g3o}"
    assert g3o["max_abs_dr2"] < 1e-10, f"Gate 3 offset R2 failed: {g3o}"

    assert g3t["echo_count_mismatches"] == 0, f"Gate 3 truncation echo count mismatch: {g3t}"
    assert g3t["max_abs_dr2star_s1"] < 1e-3, f"Gate 3 truncation R2* failed: {g3t}"
    assert g3t["water_bath_all_kept_11_echoes"] is True, "Gate 3 water bath collapsed!"

    assert g4["wls_max_abs_dr2star_s1"] < 1e-11, f"Gate 4 WLS R2* failed: {g4}"
    assert g4["wls_max_rel_ds0"] < 1e-11, f"Gate 4 WLS S0 failed: {g4}"
    assert g4["lic_max_abs_err_mg_g"] < 1e-13, f"Gate 4 LIC failed: {g4}"

    print("ALL 4 CONTAINER ORACLE GATES PASSED!")
    summary_print = {
        "gate1_mono_exp": {k: v for k, v in g1.items() if k != "fixture_curves"},
        "gate2_sqexp": {k: v for k, v in g2.items() if k != "fixture_curves"},
        "gate2_monte_carlo_R400": {f"Nc{nc}_R400": mc[f"Nc{nc}_R400"] for nc in (1, 4, 8)},
        "gate3_offset": {k: v for k, v in g3o.items() if k != "fixture_curves"},
        "gate3_truncation": {k: v for k, v in g3t.items() if k != "vials"},
        "gate4_wls_and_lic": {k: v for k, v in g4.items() if k != "lic_reference_points"},
        "full_examples_mono_and_sqexp": {
            "abdomen_mono_exp": js_results["full_examples"]["mono_exp"]["abdomen"],
            "phantom_sqexp": js_results["full_examples"]["sqexp"]["phantom"],
        },
        "vials": {k: {kk: vv for kk, vv in v.items() if kk != "curve"} for k, v in g3t["vials"].items()},
    }
    print(json.dumps(summary_print, indent=2))

    if args.write_fixture:
        fixture = {
            "oracleImage": PYTHON_IMAGE,
            "oraclePackages": {"numpy": "2.2.4", "scipy": "1.15.2", "nibabel": "5.3.2"},
            "hfDatasetCommit": HF_COMMIT,
            "r2MaxS1": R2_MAX_S1,
            "gate1_mono_exp_curves": g1["fixture_curves"],
            "gate2_sqexp_curves": g2["fixture_curves"],
            "gate3_offset_curves": g3o["fixture_curves"],
            "vials": g3t["vials"],
            "edge_references": report["edge_references"],
            "lic_reference_points": g4["lic_reference_points"],
            "full_examples": js_results["full_examples"],
            "gate_summary": {
                "gate1_mono_exp": {k: v for k, v in g1.items() if k != "fixture_curves"},
                "gate2_sqexp": {k: v for k, v in g2.items() if k != "fixture_curves"},
                "gate2_monte_carlo": mc,
                "gate3_offset": {k: v for k, v in g3o.items() if k != "fixture_curves"},
                "gate3_truncation": {k: v for k, v in g3t.items() if k != "vials"},
                "gate4_wls_and_lic": {k: v for k, v in g4.items() if k != "lic_reference_points"},
            },
        }
        args.write_fixture.parent.mkdir(parents=True, exist_ok=True)
        args.write_fixture.write_text(json.dumps(fixture, indent=2) + "\n")
        print(f"Wrote offline oracle fixture: {args.write_fixture}")


if __name__ == "__main__":
    main()
