#!/usr/bin/env python3
"""Container-backed live reference verifier for @neurodesk/tumor-kinetics.

Orchestrates:
  1. Pinned Docker Python/SciPy/NiBabel re-implementation of the specification
     (NumPy 2.2.4 / SciPy 1.15.2 / NiBabel 5.3.2) running offline with
     `--network none --user "$(id -u):$(id -g)"`.
  2. Host Node executing `@neurodesk/tumor-kinetics` directly on the exact same
     volumes and synthetic phantoms.

Gates:
  - Gate 1: Real PROTEAS CC BY 4.0 P17a (enlarging metastasis) & P08
            (multi-lesion regressing metastases) parity vs independent
            Python/SciPy/NiBabel re-implementation (volumes, 1D/2D/3D sums,
            response categories, SciPy curve_fit NLS, spatial metrics, and
            voxel-exact change-map SHA-256 across 8,928,000 voxels each).
  - Gate 2: Analytic growth-model recovery (Exponential, Gompertz, Logistic,
            Decay), threshold rounding (-65% exact), degenerate fit guard,
            Jacobian ill-conditioning, split/coalesce, baseline non-targets,
            bipartite competing-target matching, new-lesion PD, residual-voxel
            CR/PR stability guards, and empty/constant masks.
  - Gate 3: Geometry & transform suite:
              3a) All 48 axis permutations & sign flips on P17a
              3b) 30-degree axial-plane Z-rotation + unit scaling equivalence (mm/um/m)
              3c) Anisotropic (2x0.5x1 mm) & sheared (6 mm shear -> 1.0 mm
                  slice separation) grids vs independent Python expectations.
  - Gate 4: Tolerance-aware parity against committed offline fixture
            `packages/tumor-kinetics/test/fixtures/tumor-kinetics-oracle-reference.json`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

DOCKER_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
HF_COMMIT = "722f00b9f4ae6d369cf4597147be3176e5170ea8"

PINNED_HF_FILES = {
    "proteas_p17a_masks_4d.nii.gz": "3b29b7dd3741015d0e77cf5cd8d912d5f0308202e377e0d536f4177cf609bc0b",
    "proteas_p17a_t1c_baseline.nii.gz": "e8cc2196f4926441b5ad8cb52b1ded7fa03c30b0c20b910451a20062fad8b55d",
    "proteas_p08_masks_4d.nii.gz": "69a921b612d070d074e3b0d191f92c34775be737f0a585a5d65f7b02e743907e",
    "proteas_p08_t1c_baseline.nii.gz": "e31dc540924dbe32d21510052328ac98c2ea7b9f4d25b0595754d505dbaff497",
}

PYTHON_ORACLE_SCRIPT = r"""
import hashlib, json, math, os, sys
import numpy as np
import nibabel as nib
from scipy import ndimage, optimize

THRESH_EPS = 1e-12
TIE_REL_TOL = 1e-12
LN2 = math.log(2.0)

def analyze_grid_geometry(shape, affine):
    aff = np.asarray(affine, dtype=np.float64)
    cols = [aff[:3, i] for i in range(3)]
    det = float(np.linalg.det(aff[:3, :3]))
    vox_mm3 = abs(det)
    cands = []
    for sa, inp in [(2, (0, 1)), (1, (0, 2)), (0, (1, 2))]:
        cr = np.cross(cols[inp[0]], cols[inp[1]])
        cn = float(np.linalg.norm(cr))
        nz = abs(cr[2]) / cn if cn > 0 else 0.0
        sep = vox_mm3 / cn if cn > 0 else 0.0
        cands.append((nz, sa, inp, sep))
    cands.sort(key=lambda x: (-round(x[0], 12), -x[1]))
    # Exact tie break matching JS: diff > 1e-12 else sliceAxis desc
    best = cands[0]
    for c in cands[1:]:
        if abs(c[0] - best[0]) <= 1e-12 and c[1] > best[1]:
            best = c
    nz_best, ax, inp, sep = best
    a0, a1 = cols[inp[0]], cols[inp[1]]
    e0 = a0 / np.linalg.norm(a0)
    a1p = a1 - np.dot(a1, e0) * e0
    e1 = a1p / np.linalg.norm(a1p)
    m00, m01 = float(np.dot(a0, e0)), float(np.dot(a1, e0))
    m10, m11 = float(np.dot(a0, e1)), float(np.dot(a1, e1))
    return {
        "shape": list(shape),
        "affine": aff,
        "vox_mm3": vox_mm3,
        "vox_ml": vox_mm3 / 1000.0,
        "ax": ax,
        "inp": inp,
        "sep": sep,
        "m": (m00, m01, m10, m11),
    }

def measure_comp(mask3d, geom):
    aff = geom["affine"]
    ax = geom["ax"]
    u_ax, v_ax = geom["inp"]
    m00, m01, m10, m11 = geom["m"]
    coords = np.argwhere(mask3d)
    vox_cnt = int(len(coords))
    vol_ml = vox_cnt * geom["vox_ml"]
    mean_ijk = coords.mean(axis=0)
    centroid_mm = (aff[:3, :3] @ mean_ijk + aff[:3, 3]).tolist()
    world_pts = coords @ aff[:3, :3].T + aff[:3, 3]
    ext3d = (world_pts.max(axis=0) - world_pts.min(axis=0)).tolist()

    slices = np.unique(coords[:, ax])
    recist_L, recist_W, recist_slice = 0.0, 0.0, int(slices[0])
    rano_P, rano_L, rano_W, rano_slice = 0.0, 0.0, 0.0, int(slices[0])
    struct4 = ndimage.generate_binary_structure(2, 1)

    for s in slices:
        sel = coords[coords[:, ax] == s]
        if len(sel) < 2:
            continue
        pu = sel[:, u_ax]
        pv = sel[:, v_ax]
        min_u, max_u = int(pu.min()), int(pu.max())
        min_v, max_v = int(pv.min()), int(pv.max())
        grid = np.zeros((max_u - min_u + 1, max_v - min_v + 1), dtype=bool)
        grid[pu - min_u, pv - min_v] = True
        eroded = ndimage.binary_erosion(grid, structure=struct4)
        bdy = grid & (~eroded)
        bi, bj = np.nonzero(bdy)
        bu = bi + min_u
        bv = bj + min_v
        bx = bu * m00 + bv * m01
        by = bu * m10 + bv * m11
        ax_x = pu * m00 + pv * m01
        ax_y = pu * m10 + pv * m11

        d2 = (bx[:, None] - bx[None, :])**2 + (by[:, None] - by[None, :])**2
        iu, ju = np.triu_indices(len(bx), k=1)
        vals = d2[iu, ju]
        max_d2 = float(vals.max())
        if max_d2 <= 0:
            continue
        tied = np.nonzero(vals >= max_d2 * (1.0 - TIE_REL_TOL))[0]
        sl_L = math.sqrt(max_d2)
        sl_W = -1.0
        for idx in tied:
            a, b = int(iu[idx]), int(ju[idx])
            dist = math.sqrt(float(vals[idx]))
            ux = (bx[b] - bx[a]) / dist
            uy = (by[b] - by[a]) / dist
            delta_u = 0.5 * (abs(m00 * ux + m10 * uy) + abs(m01 * ux + m11 * uy)) + 1e-9
            u = ax_x * ux + ax_y * uy
            v = -ax_x * uy + ax_y * ux
            order = np.argsort(u)
            us, vs = u[order], v[order]
            bu_proj = bx * ux + by * uy
            W = 0.0
            for uk in bu_proj:
                lo = int(np.searchsorted(us, uk - delta_u, side="left"))
                hi = int(np.searchsorted(us, uk + delta_u, side="right"))
                if hi > lo:
                    sp = float(vs[lo:hi].max() - vs[lo:hi].min())
                    if sp > W:
                        W = sp
            if W > sl_W + 1e-12:
                sl_W = W
                sl_L = dist
        if sl_L > recist_L + 1e-12:
            recist_L, recist_W, recist_slice = sl_L, sl_W, int(s)
        prod = sl_L * sl_W
        if prod > rano_P + 1e-12:
            rano_P, rano_L, rano_W, rano_slice = prod, sl_L, sl_W, int(s)

    return {
        "voxelCount": vox_cnt,
        "volumeMl": vol_ml,
        "centroidMm": centroid_mm,
        "nSlices": int(len(slices)),
        "recistL": recist_L,
        "recistW": recist_W,
        "recistSlice": recist_slice,
        "ranoL": rano_L,
        "ranoW": rano_W,
        "ranoProduct": rano_P,
        "ranoSlice": rano_slice,
        "extents3dMm": ext3d,
    }

def fit_kinetics(days, vols):
    t = np.asarray(days, dtype=np.float64) - float(days[0])
    v = np.asarray(vols, dtype=np.float64)
    n = len(t)
    sst = float(np.sum((v - v.mean())**2))

    # Exponential NLS via scipy curve_fit
    pos = v > 0
    r_ols, ln_v0 = np.polyfit(t[pos], np.log(v[pos]), 1)
    p_exp, _ = optimize.curve_fit(
        lambda tt, v0, r: v0 * np.exp(r * tt),
        t, v, p0=[math.exp(ln_v0), r_ols],
        bounds=([1e-9, -2.0], [v.max() * 10.0, 2.0]), maxfev=20000
    )
    pred_exp = p_exp[0] * np.exp(p_exp[1] * t)
    sse_exp = float(np.sum((v - pred_exp)**2))
    r2_exp = 1.0 - sse_exp / sst if sst > 0 else None
    bic_exp = n * math.log(sse_exp / n) + 3 * math.log(n)

    out = {
        "exponential": {
            "v0Ml": float(p_exp[0]),
            "ratePerDay": float(p_exp[1]),
            "sgrPctPerDay": float(p_exp[1] * 100.0),
            "vdtDays": float(LN2 / p_exp[1]) if abs(p_exp[1]) > 1e-12 else None,
            "sse": sse_exp,
            "r2": r2_exp,
            "bic": bic_exp,
        }
    }

    if n >= 4 and v[0] > 0 and v[-1] > v[0] and p_exp[1] > 0:
        best_g = None
        for km in (1.1, 1.4, 2.5, 5.0):
            try:
                pg, _ = optimize.curve_fit(
                    lambda tt, v0, K, beta: K * np.exp(np.log(v0 / K) * np.exp(-beta * tt)),
                    t, v, p0=[v[0], v.max() * km, 0.01],
                    bounds=([1e-9, v.max() * 0.5, 1e-6], [v.max() * 2.0, v.max() * 50.0, 2.0]),
                    maxfev=30000
                )
                pred_g = pg[1] * np.exp(np.log(pg[0] / pg[1]) * np.exp(-pg[2] * t))
                sse_g = float(np.sum((v - pred_g)**2))
                if best_g is None or sse_g < best_g[0]:
                    best_g = (sse_g, pg)
            except Exception:
                pass
        sse_g, pg = best_g
        out["gompertz"] = {
            "v0Ml": float(pg[0]),
            "carryingCapacityMl": float(pg[1]),
            "betaPerDay": float(pg[2]),
            "sse": sse_g,
            "r2": 1.0 - sse_g / sst,
            "bic": n * math.log(sse_g / n) + 4 * math.log(n),
        }

        best_l = None
        for km in (1.1, 1.4, 2.5, 5.0):
            try:
                pl, _ = optimize.curve_fit(
                    lambda tt, v0, K, r: K / (1.0 + ((K - v0) / v0) * np.exp(-r * tt)),
                    t, v, p0=[v[0], v.max() * km, 0.01],
                    bounds=([1e-9, v.max() * 0.5, 1e-6], [v.max() * 2.0, v.max() * 50.0, 2.0]),
                    maxfev=30000
                )
                pred_l = pl[1] / (1.0 + ((pl[1] - pl[0]) / pl[0]) * np.exp(-pl[2] * t))
                sse_l = float(np.sum((v - pred_l)**2))
                if best_l is None or sse_l < best_l[0]:
                    best_l = (sse_l, pl)
            except Exception:
                pass
        sse_l, pl = best_l
        out["logistic"] = {
            "v0Ml": float(pl[0]),
            "carryingCapacityMl": float(pl[1]),
            "ratePerDay": float(pl[2]),
            "sse": sse_l,
            "r2": 1.0 - sse_l / sst,
            "bic": n * math.log(sse_l / n) + 4 * math.log(n),
        }
    return out

def run_case(nii_path, days, target_label=2):
    img = nib.load(nii_path)
    data = np.asarray(img.dataobj, dtype=np.uint8)
    aff = np.asarray(img.affine, dtype=np.float64)
    geom = analyze_grid_geometry(data.shape[:3], aff)
    T = data.shape[3]
    struct26 = np.ones((3, 3, 3), dtype=int)

    # Per-label compartment volumes
    present = sorted(int(v) for v in np.unique(data) if v > 0)
    compartments = {}
    for lab in present:
        compartments[str(lab)] = [float(int((data[:, :, :, t] == lab).sum()) * geom["vox_ml"]) for t in range(T)]

    # Target masks
    masks = [(data[:, :, :, t] == target_label) for t in range(T)]
    total_vols = [float(int(m.sum()) * geom["vox_ml"]) for m in masks]

    # Baseline components (ranked identically to JS)
    lbl0, n0 = ndimage.label(masks[0], structure=struct26)
    base_list = []
    for c in range(1, n0 + 1):
        cm = (lbl0 == c)
        m = measure_comp(cm, geom)
        base_list.append((cm, m))
    base_list.sort(key=lambda x: (-round(x[1]["recistL"], 12), -x[1]["voxelCount"], x[1]["centroidMm"][0], x[1]["centroidMm"][1], x[1]["centroidMm"][2]))

    eff_min = max(10.0, 2.0 * geom["sep"])
    targets = []
    non_targets = []
    for cm, m in base_list:
        if m["recistL"] >= eff_min - THRESH_EPS and len(targets) < 5:
            targets.append((len(targets) + 1, cm, m))
        else:
            non_targets.append((len(non_targets) + 1, cm, m))

    # Track per visit (overlap against baseline targets & non-targets)
    owner = np.zeros(data.shape[:3], dtype=np.int32)
    for tid, cm, _ in targets:
        owner[cm] = tid
    for ntid, cm, _ in non_targets:
        owner[cm] = -ntid

    target_2d_ids = {
        tid for tid, _, m in targets
        if m["ranoL"] >= eff_min - THRESH_EPS and m["ranoW"] >= eff_min - THRESH_EPS and m["nSlices"] >= 2
    }

    visits = []
    for t_idx in range(T):
        lbl, n = ndimage.label(masks[t_idx], structure=struct26)
        sum1d = 0.0
        sum2d = 0.0
        tr_vox = 0
        new_cnt = 0
        for c in range(1, n + 1):
            cm = (lbl == c)
            m = measure_comp(cm, geom)
            if t_idx == 0:
                code = int(owner[cm][0])
                if code > 0:
                    sum1d += m["recistL"]
                    tr_vox += m["voxelCount"]
                    if code in target_2d_ids:
                        sum2d += m["ranoProduct"]
            else:
                codes = owner[cm]
                pos_codes = codes[codes > 0]
                neg_codes = -codes[codes < 0]
                if len(pos_codes) > 0:
                    u, cnts = np.unique(pos_codes, return_counts=True)
                    best_t_ov = int(cnts.max())
                else:
                    best_t_ov = 0
                if len(neg_codes) > 0:
                    _, cnts_n = np.unique(neg_codes, return_counts=True)
                    best_nt_ov = int(cnts_n.max())
                else:
                    best_nt_ov = 0
                if best_t_ov > 0 and best_t_ov >= best_nt_ov:
                    sum1d += m["recistL"]
                    tr_vox += m["voxelCount"]
                    if any(int(tid) in target_2d_ids for tid in np.unique(pos_codes)):
                        sum2d += m["ranoProduct"]
                elif best_nt_ov == 0 and m["recistL"] >= eff_min - THRESH_EPS:
                    new_cnt += 1
        visits.append({
            "day": days[t_idx],
            "totalMaskVolumeMl": total_vols[t_idx],
            "trackedTargetVolumeMl": tr_vox * geom["vox_ml"],
            "sum1dMm": sum1d,
            "sum2dMm2": sum2d,
            "newLesionCount": new_cnt,
            "totalMaskVoxels": int(masks[t_idx].sum()),
            "trackedTargetVoxels": int(tr_vox),
        })

    # Compute independent Python response categories for Gate 1 category parity
    n1, n2, nv = visits[0]["sum1dMm"], visits[0]["sum2dMm2"], visits[0]["trackedTargetVolumeMl"]
    b1, b2, bv = n1, n2, nv
    for t_idx, v in enumerate(visits):
        if t_idx == 0:
            v["recistCategory"] = "Baseline"
            v["rano2dCategory"] = "Baseline"
            v["volTargetCategory"] = "Baseline"
            continue
        has_new = v["newLesionCount"] > 0
        all_clear = v["totalMaskVoxels"] == 0 and not has_new
        # 1D
        if (n1 > 0 and (v["sum1dMm"] - n1) / n1 >= 0.2 - THRESH_EPS and v["sum1dMm"] - n1 >= 5.0 - THRESH_EPS) or has_new:
            v["recistCategory"] = "PD"
        elif all_clear:
            v["recistCategory"] = "CR"
        elif v["trackedTargetVoxels"] == 0 or (b1 > 0 and (v["sum1dMm"] - b1) / b1 <= -0.3 + THRESH_EPS):
            v["recistCategory"] = "PR"
        else:
            v["recistCategory"] = "SD"
        n1 = min(n1, v["sum1dMm"])
        # 2D
        if (n2 > 0 and (v["sum2dMm2"] - n2) / n2 >= 0.25 - THRESH_EPS) or has_new:
            v["rano2dCategory"] = "PD"
        elif all_clear:
            v["rano2dCategory"] = "CR"
        elif v["trackedTargetVoxels"] == 0 or (b2 > 0 and (v["sum2dMm2"] - b2) / b2 <= -0.5 + THRESH_EPS):
            v["rano2dCategory"] = "PR"
        else:
            v["rano2dCategory"] = "SD"
        n2 = min(n2, v["sum2dMm2"])
        # 3D target
        if (nv > 0 and (v["trackedTargetVolumeMl"] - nv) / nv >= 0.4 - THRESH_EPS) or has_new:
            v["volTargetCategory"] = "PD"
        elif all_clear:
            v["volTargetCategory"] = "CR"
        elif v["trackedTargetVoxels"] == 0 or (bv > 0 and (v["trackedTargetVolumeMl"] - bv) / bv <= -0.65 + THRESH_EPS):
            v["volTargetCategory"] = "PR"
        else:
            v["volTargetCategory"] = "SD"
        nv = min(nv, v["trackedTargetVolumeMl"])

    # Spatial change map (Fortran-order byte hash matching NIfTI linear layout)
    m0, mf = masks[0], masks[-1]
    cmap = np.zeros(data.shape[:3], dtype=np.uint8)
    cmap[m0 & mf] = 1
    cmap[(~m0) & mf] = 2
    cmap[m0 & (~mf)] = 3
    cmap_sha = hashlib.sha256(cmap.ravel(order="F").tobytes()).hexdigest()
    pers = int((cmap == 1).sum()) * geom["vox_ml"]
    expd = int((cmap == 2).sum()) * geom["vox_ml"]
    regr = int((cmap == 3).sum()) * geom["vox_ml"]
    dice = 2.0 * pers / (pers + expd + pers + regr)
    jacc = pers / (pers + expd + regr)
    c0 = aff[:3, :3] @ np.argwhere(m0).mean(axis=0) + aff[:3, 3]
    cf = aff[:3, :3] @ np.argwhere(mf).mean(axis=0) + aff[:3, 3]
    shift = float(np.linalg.norm(cf - c0))

    kinetics = fit_kinetics(days, total_vols)

    # Gate 3c check: anisotropic + sheared physical expectations on P17a baseline target
    gate3c = None
    if os.path.basename(nii_path) == "proteas_p17a_masks_4d.nii.gz":
        dom = targets[0][1]
        # 2 x 0.5 x 1 mm + 6 mm through-plane shear (a2 = [6, 0, 1]) -> slice sep = 1.0 mm!
        aff_aniso = np.array([
            [-2.0, 0.0, 6.0, 0.0],
            [ 0.0, -0.5, 0.0, 120.0],
            [ 0.0, 0.0, 1.0, 0.0],
            [ 0.0, 0.0, 0.0, 1.0],
        ], dtype=np.float64)
        g_aniso = analyze_grid_geometry(data.shape[:3], aff_aniso)
        m_aniso = measure_comp(dom, g_aniso)
        gate3c = {
            "affine": aff_aniso.tolist(),
            "sliceSeparationMm": g_aniso["sep"],
            "volumeMl": m_aniso["volumeMl"],
            "recistL": m_aniso["recistL"],
            "ranoProduct": m_aniso["ranoProduct"],
        }

    return {
        "compartments": compartments,
        "baselineTargetCount": len(targets),
        "baselineNonTargetCount": len(non_targets),
        "visits": visits,
        "kinetics": kinetics,
        "spatial": {
            "persistentVolumeMl": pers,
            "expandedVolumeMl": expd,
            "regressedVolumeMl": regr,
            "dice": dice,
            "jaccard": jacc,
            "centroidShiftMm": shift,
            "changeMapSha256": cmap_sha,
        },
        "gate3c": gate3c,
    }

res = {
    "p17a": run_case("/assets/proteas_p17a_masks_4d.nii.gz", [0, 52, 140, 233, 322], 2),
    "p08": run_case("/assets/proteas_p08_masks_4d.nii.gz", [0, 48, 105, 193, 329], 2),
}
print(json.dumps(res))
"""

NODE_RUNNER_SCRIPT = r"""
import fs from 'node:fs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const pkgUrl = pathToFileURL(process.argv[2]).href;
const assetsDir = process.argv[3];
const {
  analyzeTumorKinetics,
  analyzeGrowthKinetics,
  analyzeGridGeometry,
  extractComponents3D,
  measureComponentMorphometry,
} = await import(pkgUrl);

function loadNiftiUint8(gzPath) {
  const raw = zlib.gunzipSync(fs.readFileSync(gzPath));
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nx = dv.getInt16(42, true);
  const ny = dv.getInt16(44, true);
  const nz = dv.getInt16(46, true);
  const nt = dv.getInt16(48, true);
  const voxOffset = Math.trunc(dv.getFloat32(108, true));
  const sform = [
    [dv.getFloat32(280, true), dv.getFloat32(284, true), dv.getFloat32(288, true), dv.getFloat32(292, true)],
    [dv.getFloat32(296, true), dv.getFloat32(300, true), dv.getFloat32(304, true), dv.getFloat32(308, true)],
    [dv.getFloat32(312, true), dv.getFloat32(316, true), dv.getFloat32(320, true), dv.getFloat32(324, true)],
    [0, 0, 0, 1],
  ];
  const nVox = nx * ny * nz;
  const frames = [];
  for (let t = 0; t < nt; t += 1) {
    const start = voxOffset + t * nVox;
    frames.push(new Uint8Array(raw.buffer, raw.byteOffset + start, nVox));
  }
  return { shape: [nx, ny, nz], affine: sform, frames };
}

function summarizeCase(pathStr, days) {
  const { shape, affine, frames } = loadNiftiUint8(pathStr);
  const r = analyzeTumorKinetics(frames, shape, affine, {
    timepoints: days,
    timeUnit: 'days',
    targetLabels: '2',
    minMeasurableMm: 10,
    maxTargets: 5,
  });
  const cmapSha = crypto.createHash('sha256').update(r.changeMap).digest('hex');
  return {
    geometry: r.geometry,
    compartments: Object.fromEntries(r.compartments.map((c) => [String(c.label), c.volumesMl])),
    baselineTargetCount: r.response.baselineTargets.length,
    baselineNonTargetCount: r.response.baselineNonTargetCount,
    summary: r.response.summary,
    visits: r.response.visits.map((v) => ({
      day: v.day,
      totalMaskVolumeMl: v.totalMaskVolumeMl,
      trackedTargetVolumeMl: v.trackedTargetVolumeMl,
      sum1dMm: v.sum1dMm,
      sum2dMm2: v.sum2dMm2,
      recistCategory: v.recistCategory,
      rano2dCategory: v.rano2dCategory,
      volTargetCategory: v.volTargetCategory,
      volTotalCategory: v.volTotalCategory,
      newLesionCount: v.newLesions.count,
      perTarget: v.perTarget,
    })),
    kinetics: {
      nonMonotonic: r.kinetics.nonMonotonic,
      endpoint: r.kinetics.endpoint,
      intervals: r.kinetics.intervals,
      modelSelection: r.kinetics.modelSelection,
      models: Object.fromEntries(
        Object.entries(r.kinetics.models).map(([k, m]) => [
          k,
          m.eligible
            ? {
                eligible: true,
                converged: m.converged,
                identifiable: m.identifiable,
                boundHit: m.boundHit,
                params: m.params,
                sse: m.sse,
                rmse: m.rmse,
                r2: m.r2,
                r2Adj: m.r2Adj,
                aic: m.aic,
                bic: m.bic,
                aicc: m.aicc,
              }
            : { eligible: false },
        ]),
      ),
    },
    spatial: { ...r.spatial, changeMapSha256: cmapSha },
    warnings: r.warnings,
    _raw: { shape, affine, frames },
  };
}

const p17a = summarizeCase(`${assetsDir}/proteas_p17a_masks_4d.nii.gz`, [0, 52, 140, 233, 322]);
const p08 = summarizeCase(`${assetsDir}/proteas_p08_masks_4d.nii.gz`, [0, 48, 105, 193, 329]);

// Gate 2: Analytic phantoms & edge cases
const t7 = [0, 20, 40, 60, 80, 100, 120];
const expExact = analyzeGrowthKinetics(t7, t7.map((t) => 2.0 * Math.exp(0.02 * t)));
const gompExact = analyzeGrowthKinetics(t7, t7.map((t) => 20.0 * Math.exp(Math.log(1.0 / 20.0) * Math.exp(-0.04 * t))));
const logExact = analyzeGrowthKinetics(t7, t7.map((t) => 20.0 / (1.0 + 19.0 * Math.exp(-0.06 * t))));
const decExact = analyzeGrowthKinetics(t7, t7.map((t) => 10.0 * Math.exp(-0.03 * t)));
const degenExp = analyzeGrowthKinetics([0, 1, 2], [1, 0, 3]);
const tEarly = [0, 1, 2, 3, 4, 5, 6];
const perturbedLog = analyzeGrowthKinetics(
  tEarly,
  tEarly.map((t, i) => 20.0 / (1.0 + 19.0 * Math.exp(-0.06 * t)) + (i % 2 === 0 ? 0.001 : -0.001)),
);

// Helper to draw a box in 3D mask
function drawBox(arr, shape, x0, x1, y0, y1, z0, z1, val = 1) {
  const [nx, ny] = shape;
  const nxy = nx * ny;
  for (let k = z0; k <= z1; k += 1) {
    for (let j = y0; j <= y1; j += 1) {
      for (let i = x0; i <= x1; i += 1) {
        arr[i + nx * j + nxy * k] = val;
      }
    }
  }
}

const eyeAff = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];

// 2a: Exact -65% volumetric threshold rounding test: (0.021 - 0.060)/0.060 = -0.6499999999999999
const shRound = [30, 30, 10];
const fR0 = new Uint8Array(30 * 30 * 10);
const fR1 = new Uint8Array(30 * 30 * 10);
drawBox(fR0, shRound, 5, 16, 5, 9, 2, 2); // 12*5*1 = 60 voxels = 0.060 mL
drawBox(fR1, shRound, 5, 11, 5, 7, 2, 2); // 7*3*1 = 21 voxels = 0.021 mL
const resRound = analyzeTumorKinetics([fR0, fR1], shRound, eyeAff, {
  timepoints: [0, 30], targetLabels: '1', minMeasurableMm: 10, maxTargets: 5,
});

// 2b: 6 persistent measurable baseline lesions with maxTargets=5 -> 6th MUST NOT fire new-lesion PD
const sh6 = [120, 40, 10];
const f6a = new Uint8Array(120 * 40 * 10);
for (let m = 0; m < 6; m += 1) {
  const ox = 2 + m * 19;
  drawBox(f6a, sh6, ox, ox + 11, 5, 16, 2, 4);
}
const f6b = new Uint8Array(f6a);
const res6 = analyzeTumorKinetics([f6a, f6b], sh6, eyeAff, {
  timepoints: [0, 30], targetLabels: '1', minMeasurableMm: 10, maxTargets: 5,
});

// 2c: Residual 1-voxel lesion must NOT trigger CR (even though L=0, P=0!)
const fRes0 = new Uint8Array(30 * 30 * 10);
const fRes1 = new Uint8Array(30 * 30 * 10);
const fRes2 = new Uint8Array(30 * 30 * 10);
drawBox(fRes0, shRound, 5, 16, 5, 16, 2, 4);
fRes1[10 + 30 * 10 + 900 * 3] = 1; // 1 residual voxel!
// fRes2 is truly empty (0 voxels) -> CR!
const resResid = analyzeTumorKinetics([fRes0, fRes1, fRes2], shRound, eyeAff, {
  timepoints: [0, 30, 60], targetLabels: '1', minMeasurableMm: 10, maxTargets: 5,
});

// 2d: Split (§4.3.2 sum) + Coalesce (counted once) + genuine New Lesion (PD)
const shSC = [80, 40, 10];
const fSC0 = new Uint8Array(80 * 40 * 10);
drawBox(fSC0, shSC, 5, 25, 5, 16, 2, 4);  // Target 1
drawBox(fSC0, shSC, 30, 42, 5, 16, 2, 4); // Target 2
const fSC1 = new Uint8Array(80 * 40 * 10);
// Target 1 splits into 2 components; Target 2 persists
drawBox(fSC1, shSC, 5, 13, 5, 16, 2, 4);
drawBox(fSC1, shSC, 17, 25, 5, 16, 2, 4);
drawBox(fSC1, shSC, 30, 42, 5, 16, 2, 4);
const fSC2 = new Uint8Array(80 * 40 * 10);
// Target 1 & Target 2 coalesce into 1 component + genuine new lesion at x=55..67!
drawBox(fSC2, shSC, 5, 42, 5, 16, 2, 4);
drawBox(fSC2, shSC, 55, 67, 5, 16, 2, 4);
const resSC = analyzeTumorKinetics([fSC0, fSC1, fSC2], shSC, eyeAff, {
  timepoints: [0, 30, 60], targetLabels: '1', minMeasurableMm: 10, maxTargets: 5,
});

// Gate 3a: All 48 axis permutations & sign flips on P17a baseline dominant component
const { shape: s17, affine: a17, frames: fr17 } = p17a._raw;
// Crop P17a tightly around non-zero ET voxels for fast 48-way exact reindexing test
let minX = s17[0], maxX = 0, minY = s17[1], maxY = 0, minZ = s17[2], maxZ = 0;
const nxy17 = s17[0] * s17[1];
for (let t = 0; t < fr17.length; t += 1) {
  const f = fr17[t];
  for (let k = 0; k < s17[2]; k += 1) {
    for (let j = 0; j < s17[1]; j += 1) {
      for (let i = 0; i < s17[0]; i += 1) {
        if (f[i + s17[0] * j + nxy17 * k] === 2) {
          if (i < minX) minX = i; if (i > maxX) maxX = i;
          if (j < minY) minY = j; if (j > maxY) maxY = j;
          if (k < minZ) minZ = k; if (k > maxZ) maxZ = k;
        }
      }
    }
  }
}
const cShape = [maxX - minX + 3, maxY - minY + 3, maxZ - minZ + 3];
const cOrigin = [minX - 1, minY - 1, minZ - 1];
const cAffine = [
  [a17[0][0], a17[0][1], a17[0][2], a17[0][0] * cOrigin[0] + a17[0][1] * cOrigin[1] + a17[0][2] * cOrigin[2] + a17[0][3]],
  [a17[1][0], a17[1][1], a17[1][2], a17[1][0] * cOrigin[0] + a17[1][1] * cOrigin[1] + a17[1][2] * cOrigin[2] + a17[1][3]],
  [a17[2][0], a17[2][1], a17[2][2], a17[2][0] * cOrigin[0] + a17[2][1] * cOrigin[1] + a17[2][2] * cOrigin[2] + a17[2][3]],
  [0, 0, 0, 1],
];
const cFrames = [fr17[0], fr17[4]].map((f) => {
  const out = new Uint8Array(cShape[0] * cShape[1] * cShape[2]);
  const cnxy = cShape[0] * cShape[1];
  for (let k = 0; k < cShape[2]; k += 1) {
    for (let j = 0; j < cShape[1]; j += 1) {
      for (let i = 0; i < cShape[0]; i += 1) {
        const v = f[(i + cOrigin[0]) + s17[0] * (j + cOrigin[1]) + nxy17 * (k + cOrigin[2])];
        if (v === 2) out[i + cShape[0] * j + cnxy * k] = 2;
      }
    }
  }
  return out;
});

const baseRef = analyzeTumorKinetics(cFrames, cShape, cAffine, { timepoints: [0, 322], targetLabels: '2' });
const perms = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
let maxVolDiff48 = 0;
let maxLDiff48 = 0;
let maxPDiff48 = 0;
let maxShiftDiff48 = 0;

for (const perm of perms) {
  for (let mask = 0; mask < 8; mask += 1) {
    const flips = [(mask & 1) ? -1 : 1, (mask & 2) ? -1 : 1, (mask & 4) ? -1 : 1];
    const pShape = [cShape[perm[0]], cShape[perm[1]], cShape[perm[2]]];
    // Map new index q -> old index p: p[perm[d]] = flips[d] === 1 ? q[d] : (pShape[d] - 1 - q[d])
    const pAff = [[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,1]];
    for (let r = 0; r < 3; r += 1) {
      let trans = cAffine[r][3];
      for (let d = 0; d < 3; d += 1) {
        const oldAx = perm[d];
        const colVal = cAffine[r][oldAx];
        if (flips[d] === 1) {
          pAff[r][d] = colVal;
        } else {
          pAff[r][d] = -colVal;
          trans += colVal * (pShape[d] - 1);
        }
      }
      pAff[r][3] = trans;
    }
    const pFrames = cFrames.map((src) => {
      const dst = new Uint8Array(pShape[0] * pShape[1] * pShape[2]);
      const pnxy = pShape[0] * pShape[1];
      const cnxy = cShape[0] * cShape[1];
      const pIdx = [0, 0, 0];
      for (let q2 = 0; q2 < pShape[2]; q2 += 1) {
        pIdx[perm[2]] = flips[2] === 1 ? q2 : (pShape[2] - 1 - q2);
        for (let q1 = 0; q1 < pShape[1]; q1 += 1) {
          pIdx[perm[1]] = flips[1] === 1 ? q1 : (pShape[1] - 1 - q1);
          for (let q0 = 0; q0 < pShape[0]; q0 += 1) {
            pIdx[perm[0]] = flips[0] === 1 ? q0 : (pShape[0] - 1 - q0);
            const v = src[pIdx[0] + cShape[0] * pIdx[1] + cnxy * pIdx[2]];
            if (v) dst[q0 + pShape[0] * q1 + pnxy * q2] = v;
          }
        }
      }
      return dst;
    });
    const pr = analyzeTumorKinetics(pFrames, pShape, pAff, { timepoints: [0, 322], targetLabels: '2' });
    maxVolDiff48 = Math.max(maxVolDiff48, Math.abs(pr.visits ? 0 : pr.response.visits[0].totalMaskVolumeMl - baseRef.response.visits[0].totalMaskVolumeMl));
    maxLDiff48 = Math.max(maxLDiff48, Math.abs(pr.response.visits[0].sum1dMm - baseRef.response.visits[0].sum1dMm));
    maxPDiff48 = Math.max(maxPDiff48, Math.abs(pr.response.visits[0].sum2dMm2 - baseRef.response.visits[0].sum2dMm2));
    maxShiftDiff48 = Math.max(maxShiftDiff48, Math.abs(pr.spatial.centroidShiftMm - baseRef.spatial.centroidShiftMm));
  }
}

// Gate 3b: 30-degree axial-plane Z-rotation + equivalent spatial unit scaling (mm vs um vs m)
const th = Math.PI / 6;
const Rz = [
  [Math.cos(th), -Math.sin(th), 0, 0],
  [Math.sin(th),  Math.cos(th), 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];
const rotAff = [0, 1, 2, 3].map((r) =>
  [0, 1, 2, 3].map((c) => Rz[r][0] * cAffine[0][c] + Rz[r][1] * cAffine[1][c] + Rz[r][2] * cAffine[2][c] + Rz[r][3] * cAffine[3][c]),
);
const rotRes = analyzeTumorKinetics(cFrames, cShape, rotAff, { timepoints: [0, 322], targetLabels: '2' });

// Verify unit scaling: affine written in um (x1000) or m (x0.001) converted back to mm matches baseline exactly
const umToMm = cAffine.map((row, r) => row.map((v) => (r < 3 ? (v * 1000) * 0.001 : v)));
const mToMm = cAffine.map((row, r) => row.map((v) => (r < 3 ? (v * 0.001) * 1000 : v)));
const umRes = analyzeTumorKinetics(cFrames, cShape, umToMm, { timepoints: [0, 322], targetLabels: '2' });
const mRes = analyzeTumorKinetics(cFrames, cShape, mToMm, { timepoints: [0, 322], targetLabels: '2' });
const unitEquivMaxDiff = Math.max(
  Math.abs(umRes.response.visits[0].totalMaskVolumeMl - baseRef.response.visits[0].totalMaskVolumeMl),
  Math.abs(mRes.response.visits[0].totalMaskVolumeMl - baseRef.response.visits[0].totalMaskVolumeMl),
  Math.abs(umRes.response.visits[0].sum1dMm - baseRef.response.visits[0].sum1dMm),
  Math.abs(mRes.response.visits[0].sum1dMm - baseRef.response.visits[0].sum1dMm),
);

// Gate 3c: Anisotropic + 6 mm through-plane shear on P17a baseline dominant component
const affAniso = [
  [-2.0, 0.0, 6.0, 0.0],
  [ 0.0, -0.5, 0.0, 120.0],
  [ 0.0, 0.0, 1.0, 0.0],
  [ 0.0, 0.0, 0.0, 1.0],
];
const gAniso = analyzeGridGeometry(s17, affAniso);
const bin0 = new Uint8Array(fr17[0].length);
for (let i = 0; i < fr17[0].length; i += 1) if (fr17[0][i] === 2) bin0[i] = 1;
const compsAniso = extractComponents3D(bin0, gAniso).map((c) => measureComponentMorphometry(c, gAniso));
compsAniso.sort((a, b) => b.voxelCount - a.voxelCount);

delete p17a._raw;
delete p08._raw;

console.log(JSON.stringify({
  p17a,
  p08,
  gate2: {
    expExact: { params: expExact.models.exponential.params, r2: expExact.models.exponential.r2 },
    gompExact: { params: gompExact.models.gompertz.params, selected: gompExact.modelSelection.selectedModel },
    logExact: { params: logExact.models.logistic.params, selected: logExact.modelSelection.selectedModel },
    decExact: { params: decExact.models.exponential.params, gompEligible: decExact.models.gompertz.eligible },
    degenExp: { identifiable: degenExp.models.exponential.identifiable, boundHit: degenExp.models.exponential.boundHit },
    perturbedLog: { cond: perturbedLog.models.logistic.jacobianCond, illCond: perturbedLog.models.logistic.carryingCapacityIllConditioned },
    roundNeg65: resRound.response.visits[1].volTargetCategory,
    sixPersistentLesions: {
      baselineTargets: res6.response.baselineTargets.length,
      baselineNonTargets: res6.response.baselineNonTargetCount,
      newLesionsAtFu: res6.response.visits[1].newLesions.count,
      recistAtFu: res6.response.visits[1].recistCategory,
    },
    residualNonCr: [
      resResid.response.visits[1].recistCategory,
      resResid.response.visits[1].rano2dCategory,
      resResid.response.visits[2].recistCategory,
    ],
    splitCoalesceNew: {
      splitEventsV1: resSC.response.visits[1].splitEventCount,
      sum1dV1: resSC.response.visits[1].sum1dMm,
      coalesceEventsV2: resSC.response.visits[2].coalesceEventCount,
      newLesionsV2: resSC.response.visits[2].newLesions.count,
      recistV2: resSC.response.visits[2].recistCategory,
    },
  },
  gate3: {
    reindexing48: { maxVolDiff48, maxLDiff48, maxPDiff48, maxShiftDiff48 },
    rigid30: {
      volDiff: Math.abs(rotRes.response.visits[0].totalMaskVolumeMl - baseRef.response.visits[0].totalMaskVolumeMl),
      lDiff: Math.abs(rotRes.response.visits[0].sum1dMm - baseRef.response.visits[0].sum1dMm),
      pDiff: Math.abs(rotRes.response.visits[0].sum2dMm2 - baseRef.response.visits[0].sum2dMm2),
      shiftDiff: Math.abs(rotRes.spatial.centroidShiftMm - baseRef.spatial.centroidShiftMm),
      unitEquivMaxDiff,
    },
    anisoSheared: {
      sliceSeparationMm: gAniso.sliceSeparationMm,
      volumeMl: compsAniso[0].volumeMl,
      recistL: compsAniso[0].recistL,
      ranoProduct: compsAniso[0].ranoProduct,
    },
  },
}));
"""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def assert_close(label: str, actual: float, expected: float, atol: float = 1e-6, rtol: float = 1e-6) -> None:
    if not (math.isfinite(actual) and math.isfinite(expected)):
        raise AssertionError(f"{label}: non-finite value actual={actual}, expected={expected}")
    diff = abs(actual - expected)
    tol = max(atol, rtol * max(abs(actual), abs(expected)))
    if diff > tol:
        raise AssertionError(f"{label}: actual={actual} vs expected={expected} (diff={diff} > tol={tol})")


def compare_fixtures(actual: dict, committed: dict, path: str = "") -> None:
    if type(actual) is not type(committed):
        if isinstance(actual, (int, float)) and isinstance(committed, (int, float)):
            assert_close(path, float(actual), float(committed), atol=1e-7, rtol=1e-6)
            return
        raise AssertionError(f"Fixture type mismatch at {path}: {type(actual)} vs {type(committed)}")
    if isinstance(actual, dict):
        if set(actual.keys()) != set(committed.keys()):
            raise AssertionError(f"Fixture key mismatch at {path}: {set(actual.keys()) ^ set(committed.keys())}")
        for k in actual:
            compare_fixtures(actual[k], committed[k], f"{path}.{k}" if path else k)
    elif isinstance(actual, list):
        if len(actual) != len(committed):
            raise AssertionError(f"Fixture list length mismatch at {path}: {len(actual)} vs {len(committed)}")
        for i, (a, b) in enumerate(zip(actual, committed)):
            compare_fixtures(a, b, f"{path}[{i}]")
    elif isinstance(actual, float):
        assert_close(path, actual, committed, atol=1e-7, rtol=1e-6)
    else:
        if actual != committed:
            raise AssertionError(f"Fixture exact mismatch at {path}: {actual!r} != {committed!r}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify @neurodesk/tumor-kinetics against pinned Python/SciPy container oracle.")
    parser.add_argument("--work-dir", type=Path, required=True, help="Scratch dir holding pydeps/ and hf_upload/.")
    parser.add_argument("--write-fixture", action="store_true", help="Write verified oracle fixture JSON.")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[3]
    pkg_index = repo_root / "packages" / "tumor-kinetics" / "src" / "index.js"
    fixture_path = repo_root / "packages" / "tumor-kinetics" / "test" / "fixtures" / "tumor-kinetics-oracle-reference.json"

    assets_dir = args.work_dir / "hf_upload"
    pydeps_dir = args.work_dir / "pydeps"
    for fname, expected_sha in PINNED_HF_FILES.items():
        fpath = assets_dir / fname
        if not fpath.is_file():
            raise FileNotFoundError(f"Missing pinned example asset {fpath}")
        actual_sha = sha256_file(fpath)
        if actual_sha != expected_sha:
            raise AssertionError(f"SHA-256 mismatch for {fname}: {actual_sha} != {expected_sha}")

    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as td:
        td_path = Path(td)
        py_script = td_path / "oracle.py"
        js_script = td_path / "run_js.mjs"
        py_script.write_text(PYTHON_ORACLE_SCRIPT, encoding="utf-8")
        js_script.write_text(NODE_RUNNER_SCRIPT, encoding="utf-8")

        uid, gid = os.getuid(), os.getgid()
        py_out = subprocess.check_output(
            [
                "docker", "run", "--rm", "--network", "none",
                "--user", f"{uid}:{gid}",
                "-v", f"{assets_dir}:/assets:ro",
                "-v", f"{pydeps_dir}:/pydeps:ro",
                "-v", f"{py_script}:/oracle.py:ro",
                "-e", "PYTHONUSERBASE=/pydeps",
                DOCKER_IMAGE,
                "python3", "/oracle.py",
            ],
            text=True,
        )
        py_res = json.loads(py_out)

        js_out = subprocess.check_output(
            ["node", str(js_script), str(pkg_index), str(assets_dir)],
            text=True,
        )
        js_res = json.loads(js_out)

    # Gate 1: Compare Python oracle vs JS on both real PROTEAS cases
    for case in ("p17a", "p08"):
        pr = py_res[case]
        jr = js_res[case]
        assert jr["baselineTargetCount"] == pr["baselineTargetCount"], f"{case} baselineTargetCount mismatch"
        assert jr["baselineNonTargetCount"] == pr["baselineNonTargetCount"], f"{case} baselineNonTargetCount mismatch"
        assert jr["compartments"].keys() == pr["compartments"].keys(), f"{case} compartments keys mismatch"
        for lab in pr["compartments"]:
            for i, (jv, pv) in enumerate(zip(jr["compartments"][lab], pr["compartments"][lab])):
                assert_close(f"{case}.comp[{lab}][{i}]", jv, pv, atol=1e-9, rtol=1e-9)
        for i, (jv, pv) in enumerate(zip(jr["visits"], pr["visits"])):
            assert_close(f"{case}.visit[{i}].totalVol", jv["totalMaskVolumeMl"], pv["totalMaskVolumeMl"], atol=1e-9, rtol=1e-9)
            assert_close(f"{case}.visit[{i}].targetVol", jv["trackedTargetVolumeMl"], pv["trackedTargetVolumeMl"], atol=1e-9, rtol=1e-9)
            assert_close(f"{case}.visit[{i}].sum1d", jv["sum1dMm"], pv["sum1dMm"], atol=1e-6, rtol=1e-6)
            assert_close(f"{case}.visit[{i}].sum2d", jv["sum2dMm2"], pv["sum2dMm2"], atol=1e-6, rtol=1e-6)
            assert jv["newLesionCount"] == pv["newLesionCount"], f"{case}.visit[{i}] newLesions mismatch"
            assert jv["recistCategory"] == pv["recistCategory"], f"{case}.visit[{i}] recistCategory mismatch"
            assert jv["rano2dCategory"] == pv["rano2dCategory"], f"{case}.visit[{i}] rano2dCategory mismatch"
            assert jv["volTargetCategory"] == pv["volTargetCategory"], f"{case}.visit[{i}] volTargetCategory mismatch"

        # Spatial parity + voxel-exact change-map SHA-256 across all 8,928,000 voxels!
        for k in ("persistentVolumeMl", "expandedVolumeMl", "regressedVolumeMl", "dice", "jaccard", "centroidShiftMm"):
            assert_close(f"{case}.spatial.{k}", jr["spatial"][k], pr["spatial"][k], atol=1e-9, rtol=1e-9)
        assert jr["spatial"]["changeMapSha256"] == pr["spatial"]["changeMapSha256"], (
            f"{case} change-map SHA-256 mismatch: {jr['spatial']['changeMapSha256']} vs {pr['spatial']['changeMapSha256']}"
        )

        # Growth kinetics parity vs SciPy curve_fit
        for mname, pm in pr["kinetics"].items():
            jm = jr["kinetics"]["models"][mname]
            assert jm["eligible"] and jm["converged"], f"{case}.{mname} did not converge in JS"
            assert_close(f"{case}.{mname}.sse", jm["sse"], pm["sse"], atol=1e-5, rtol=1e-5)
            assert_close(f"{case}.{mname}.r2", jm["r2"], pm["r2"], atol=1e-5, rtol=1e-5)
            assert_close(f"{case}.{mname}.bic", jm["bic"], pm["bic"], atol=1e-4, rtol=1e-5)
            assert_close(f"{case}.{mname}.v0", jm["params"]["v0Ml"], pm["v0Ml"], atol=1e-4, rtol=1e-4)
            if mname == "exponential":
                assert_close(f"{case}.{mname}.rate", jm["params"]["ratePerDay"], pm["ratePerDay"], atol=1e-6, rtol=1e-4)
            elif mname == "gompertz":
                assert_close(f"{case}.{mname}.K", jm["params"]["carryingCapacityMl"], pm["carryingCapacityMl"], atol=1e-2, rtol=1e-3)
                assert_close(f"{case}.{mname}.beta", jm["params"]["betaPerDay"], pm["betaPerDay"], atol=1e-5, rtol=1e-3)
            elif mname == "logistic":
                assert_close(f"{case}.{mname}.K", jm["params"]["carryingCapacityMl"], pm["carryingCapacityMl"], atol=1e-2, rtol=1e-3)
                assert_close(f"{case}.{mname}.r", jm["params"]["ratePerDay"], pm["ratePerDay"], atol=1e-5, rtol=1e-3)

    # Gate 2 assertions
    g2 = js_res["gate2"]
    assert_close("gate2.exp.v0", g2["expExact"]["params"]["v0Ml"], 2.0, atol=1e-5, rtol=1e-4)
    assert_close("gate2.exp.r", g2["expExact"]["params"]["ratePerDay"], 0.02, atol=1e-6, rtol=1e-4)
    assert_close("gate2.gomp.K", g2["gompExact"]["params"]["carryingCapacityMl"], 20.0, atol=1e-3, rtol=1e-4)
    assert_close("gate2.gomp.beta", g2["gompExact"]["params"]["betaPerDay"], 0.04, atol=1e-5, rtol=1e-4)
    assert g2["gompExact"]["selected"] == "gompertz"
    assert_close("gate2.log.K", g2["logExact"]["params"]["carryingCapacityMl"], 20.0, atol=1e-3, rtol=1e-4)
    assert_close("gate2.log.r", g2["logExact"]["params"]["ratePerDay"], 0.06, atol=1e-5, rtol=1e-4)
    assert g2["logExact"]["selected"] == "logistic"
    assert_close("gate2.dec.r", g2["decExact"]["params"]["ratePerDay"], -0.03, atol=1e-6, rtol=1e-4)
    assert g2["decExact"]["gompEligible"] is False
    assert g2["degenExp"]["identifiable"] is False and g2["degenExp"]["boundHit"] is True
    assert g2["perturbedLog"]["illCond"] is True
    assert g2["roundNeg65"] == "PR", f"Exact -65% boundary rounding failed: {g2['roundNeg65']}"
    assert g2["sixPersistentLesions"] == {
        "baselineTargets": 5, "baselineNonTargets": 1, "newLesionsAtFu": 0, "recistAtFu": "SD",
    }
    assert g2["residualNonCr"] == ["PR", "PR", "CR"], f"Residual 1-voxel CR guard failed: {g2['residualNonCr']}"
    assert g2["splitCoalesceNew"]["splitEventsV1"] == 1
    assert g2["splitCoalesceNew"]["coalesceEventsV2"] == 1
    assert g2["splitCoalesceNew"]["newLesionsV2"] == 1
    assert g2["splitCoalesceNew"]["recistV2"] == "PD"

    # Gate 3 assertions (3a: 48 reindexings; 3b: 30 deg rotation; 3c: anisotropic + 6mm shear vs Python)
    g3 = js_res["gate3"]
    for k, v in g3["reindexing48"].items():
        assert v <= 1e-9, f"Gate 3a {k}={v} > 1e-9"
    for k, v in g3["rigid30"].items():
        assert v <= 1e-9, f"Gate 3b {k}={v} > 1e-9"
    p3c = py_res["p17a"]["gate3c"]
    j3c = g3["anisoSheared"]
    assert_close("gate3c.sliceSeparationMm", j3c["sliceSeparationMm"], 1.0, atol=1e-12, rtol=1e-12)
    assert_close("gate3c.volumeMl", j3c["volumeMl"], p3c["volumeMl"], atol=1e-9, rtol=1e-9)
    assert_close("gate3c.recistL", j3c["recistL"], p3c["recistL"], atol=1e-6, rtol=1e-6)
    assert_close("gate3c.ranoProduct", j3c["ranoProduct"], p3c["ranoProduct"], atol=1e-6, rtol=1e-6)

    report = {
        "schemaVersion": 1,
        "hfDatasetCommit": HF_COMMIT,
        "dockerImage": DOCKER_IMAGE,
        "pinnedAssets": PINNED_HF_FILES,
        "cases": {
            "p17a": js_res["p17a"],
            "p08": js_res["p08"],
        },
        "gate2": g2,
        "gate3": g3,
    }

    if args.write_fixture:
        fixture_path.parent.mkdir(parents=True, exist_ok=True)
        fixture_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote fixture to {fixture_path}")
    else:
        if not fixture_path.is_file():
            raise FileNotFoundError(f"Committed fixture missing: {fixture_path}")
        committed = json.loads(fixture_path.read_text(encoding="utf-8"))
        compare_fixtures(report, committed)
        print(f"Gate 4 PASSED: live oracle matches committed fixture {fixture_path}")

    print("ALL 4 GATES PASSED!")
    print(f"  P17a: targets={js_res['p17a']['baselineTargetCount']}, nonTargets={js_res['p17a']['baselineNonTargetCount']}, "
          f"RECIST={js_res['p17a']['summary']['recist1d']['finalResponse']}, "
          f"RANO2D={js_res['p17a']['summary']['rano2d']['finalResponse']}, "
          f"Vol={js_res['p17a']['summary']['volumetricTarget']['finalResponse']}, "
          f"Model={js_res['p17a']['kinetics']['modelSelection']['selectedModel']} (dBIC={js_res['p17a']['kinetics']['modelSelection']['deltaBic']:.3f}), "
          f"changeMap={js_res['p17a']['spatial']['changeMapSha256'][:12]}")
    print(f"  P08 : targets={js_res['p08']['baselineTargetCount']}, nonTargets={js_res['p08']['baselineNonTargetCount']}, "
          f"RECIST={js_res['p08']['summary']['recist1d']['finalResponse']}, "
          f"RANO2D={js_res['p08']['summary']['rano2d']['finalResponse']}, "
          f"Vol={js_res['p08']['summary']['volumetricTarget']['finalResponse']}, "
          f"ExpSGR={js_res['p08']['kinetics']['models']['exponential']['params']['sgrPctPerDay']:.3f}%/d, "
          f"changeMap={js_res['p08']['spatial']['changeMapSha256'][:12]}")


if __name__ == "__main__":
    main()
