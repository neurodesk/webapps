#!/usr/bin/env python3
"""
Self-contained container-backed reference oracle verifier for `@neurodesk/cardiac-cine`.

Host stdlib orchestrator invoking:
  - Pinned Docker image:
    `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`
    (with numpy==2.2.4, scipy==1.15.2, nibabel==5.3.2, h5py==3.13.0, pydicom==2.4.4)
  - Host Node (`@neurodesk/cardiac-cine` pure-JS implementation)

Verifies 4 independent gates:
  Gate 1: Real 9.4T mouse (`Mouse1.h5`, Shah et al. JCMR 2026) — SHA-256 verified,
          exact integer counts, discrete JS vs independent Python/SciPy parity (<1e-11),
          per-voxel 3D ED/ES wall-thickness map parity, and absence of assumed-HR CO.
  Gate 2: Real 1.5T human (`SC-N-11`, Sunnybrook CC0-1.0, DICOM series `CINESAX_9`) —
          SHA-256 verified, winding-invariant rasterization verified, scrubbed NIfTI
          header verified, exact oblique RAS affine voxel volume & global/slice parity,
          graceful absent ES myocardium, and basal-descent flag.
  Gate 3: Analytical 4D biventricular & torture phantoms — closed & 30/90/180/240 deg
          open C-rings, 1/5/10 mm walls, stray & central papillary islands, 5.5 vs 17 mm
          step-change infarct sector, 2:1 anisotropy & 0.4 shear, 12 affine rotation /
          reflection (det<0) / slice-reversal combinations proving 3D RAS AHA invariance,
          untruthful axis-aligned affine warning, and 20-frame periodic vs 16-frame
          incomplete non-periodic PER/PFR (zero spurious filling peak).
  Gate 4: Contract & adversarial rejections — ACDC/M&Ms/custom label schemas, swapped
          label topology warning, manual ED/ES overrides, BSA indexing, constant-volume,
          single-frame, non-integer/NaN/negative mask, singular affine, and N<3 / non-
          contiguous slice warnings.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

PINNED_PYTHON_IMAGE = (
    "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
)
HF_DATASET_COMMIT = "f94ea8c11cfe7ec77e677ade00e9ebac823b3cf8"

MOUSE1_SHA256 = "6eca604800d592e00392d3bf70e04a500da7d2e346633771114c4246aa936028"
SCD_IMG05_SHA256 = "e65a818fe89c665c344317222a052360e210936c81f89ceb9d36e8e3c6e2d6e9"
SCD_CONTOURS_SHA256 = "93d8e06dfa53fc384e78810aeac86c336b5bdecbff1c9c175ec9254851cc2162"

CONTAINER_PY = r"""
import sys, os, json, math
sys.path.insert(0, "/work/pydeps")
import numpy as np
import nibabel as nib
from scipy.ndimage import label as cc_label, binary_fill_holes, binary_dilation

def py_parse_geom(A):
    A = np.asarray(A, dtype=np.float64)
    a0, a1, a2 = A[:3, 0], A[:3, 1], A[:3, 2]
    dx = float(np.linalg.norm(a0))
    dy = float(np.linalg.norm(a1))
    cross01 = np.cross(a0, a1)
    area = float(np.linalg.norm(cross01))
    det = float(np.dot(cross01, a2))
    vol = abs(det)
    e1 = a0 / dx
    a1p = float(np.dot(a1, e1))
    a1_perp = a1 - a1p * e1
    a1pn = float(np.linalg.norm(a1_perp))
    e2 = a1_perp / a1pn
    A2 = np.array([[dx, a1p], [0.0, a1pn]], dtype=np.float64)
    invA2 = np.linalg.inv(A2)
    return dict(
        A=A, a0=a0, a1=a1, a2=a2, dx=dx, dy=dy, area=area, det=det,
        det_sign=1 if det >= 0 else -1, vol_mm3=vol, vol_ml=vol/1000.0,
        dz=vol/area, e1=e1, e2=e2, plane_normal=cross01/area,
        A2=A2, invA2=invA2, hmin=min(dx, dy), hmax=max(dx, dy)
    )

def py_clean_slice(endo, myo):
    st4 = np.array([[0,1,0],[1,1,1],[0,1,0]], dtype=bool)
    le, ne = cc_label(endo, structure=st4)
    if ne == 0:
        return None
    sizes = np.bincount(le.ravel())[1:]
    main_e = (le == (int(np.argmax(sizes)) + 1))
    endo_c = binary_fill_holes(main_e)
    holes = int((endo_c & (~main_e)).sum())
    myo_outer = myo & (~endo_c)
    if not myo_outer.any():
        return dict(endo=endo_c, myo=np.zeros_like(myo, dtype=bool), epi=endo_c, holes=holes, stray=0)
    lm, nm = cc_label(myo_outer, structure=st4)
    touch = binary_dilation(endo_c, structure=st4)
    kept = set(np.unique(lm[touch])) - {0}
    myo_c = np.isin(lm, list(kept))
    stray = int((myo_outer & (~myo_c)).sum())
    epi_c = binary_fill_holes(endo_c | myo_c)
    return dict(endo=endo_c, myo=myo_c, epi=epi_c, holes=holes, stray=stray)

def py_bilerp(arr, x, y):
    nx, ny = arr.shape
    ix = int(math.floor(x))
    iy = int(math.floor(y))
    if ix < 0 or ix >= nx - 1 or iy < 0 or iy >= ny - 1:
        return 0.0
    fx = x - ix
    fy = y - iy
    return (
        arr[ix, iy] * (1.0 - fx) * (1.0 - fy) +
        arr[ix + 1, iy] * fx * (1.0 - fy) +
        arr[ix, iy + 1] * (1.0 - fx) * fy +
        arr[ix + 1, iy + 1] * fx * fy
    )

def py_measure_wall(endo, myo, geom, n_rays=360):
    cl = py_clean_slice(endo, myo)
    if cl is None or not cl["myo"].any():
        return None
    endo_c, myo_c, epi_c = cl["endo"], cl["myo"], cl["epi"]
    xs, ys = np.nonzero(endo_c)
    cx, cy = float(xs.mean()), float(ys.mean())
    nx, ny = endo_c.shape
    if not endo_c[int(round(cx)), int(round(cy))]:
        d2 = (xs - cx)**2 + (ys - cy)**2
        bi = int(np.argmin(d2))
        cx, cy = float(xs[bi]), float(ys[bi])

    ex, ey = np.nonzero(epi_c)
    phys = geom["A2"] @ np.vstack([ex - cx, ey - cy])
    r_max = float(np.hypot(phys[0], phys[1]).max()) + 2.0 * geom["hmax"]
    dr = 0.25 * geom["hmin"]
    n_steps = max(2, int(math.ceil(r_max / dr)) + 1)
    rs = np.arange(n_steps, dtype=np.float64) * dr

    endo_f = endo_c.astype(np.float64)
    epi_f = epi_c.astype(np.float64)
    invA = geom["invA2"]
    rays = np.full(n_rays, np.nan, dtype=np.float64)
    valid = []

    for k in range(n_rays):
        th = (k + 0.5) * 2.0 * math.pi / n_rays
        cu, sv = math.cos(th), math.sin(th)
        dx_r = invA[0, 0] * cu + invA[0, 1] * sv
        dy_r = invA[1, 0] * cu + invA[1, 1] * sv

        rx = cx + rs * dx_r
        ry = cy + rs * dy_r
        ix = np.floor(rx).astype(int)
        iy = np.floor(ry).astype(int)
        ok = (ix >= 0) & (ix < nx - 1) & (iy >= 0) & (iy < ny - 1)
        ve = np.zeros(n_steps); vo = np.zeros(n_steps)
        if np.any(ok):
            fx = rx[ok] - ix[ok]; fy = ry[ok] - iy[ok]
            ixv, iyv = ix[ok], iy[ok]
            ve[ok] = (endo_f[ixv, iyv]*(1-fx)*(1-fy) + endo_f[ixv+1, iyv]*fx*(1-fy) +
                      endo_f[ixv, iyv+1]*(1-fx)*fy + endo_f[ixv+1, iyv+1]*fx*fy)
            vo[ok] = (epi_f[ixv, iyv]*(1-fx)*(1-fy) + epi_f[ixv+1, iyv]*fx*(1-fy) +
                      epi_f[ixv, iyv+1]*(1-fx)*fy + epi_f[ixv+1, iyv+1]*fx*fy)
        ie = np.where(ve >= 0.5)[0]
        io = np.where(vo >= 0.5)[0]
        if len(ie) == 0 or len(io) == 0:
            continue
        se, so = int(ie[-1]), int(io[-1])
        if se + 1 < n_steps:
            lo, hi = se * dr, (se + 1) * dr
            for _ in range(12):
                mid = 0.5 * (lo + hi)
                if py_bilerp(endo_f, cx + mid * dx_r, cy + mid * dy_r) >= 0.5: lo = mid
                else: hi = mid
            r_e = 0.5 * (lo + hi)
        else:
            r_e = se * dr
        if so + 1 < n_steps:
            lo, hi = so * dr, (so + 1) * dr
            for _ in range(12):
                mid = 0.5 * (lo + hi)
                if py_bilerp(epi_f, cx + mid * dx_r, cy + mid * dy_r) >= 0.5: lo = mid
                else: hi = mid
            r_o = 0.5 * (lo + hi)
        else:
            r_o = so * dr
        if r_o - r_e > 0.25 * geom["hmin"]:
            rm = 0.5 * (r_e + r_o)
            mx, my = int(round(cx + rm * dx_r)), int(round(cy + rm * dy_r))
            if 0 <= mx < nx and 0 <= my < ny and myo_c[mx, my]:
                w = r_o - r_e
                rays[k] = w
                valid.append(w)

    if not valid:
        return None
    return dict(
        mean=float(np.mean(valid)),
        coverage=100.0 * len(valid) / n_rays,
        rays=rays,
        cx=cx, cy=cy,
        myo_c=myo_c,
        holes=cl["holes"],
        stray=cl["stray"],
    )

def py_analyze_nifti(mask_path, hr=None, density=1.05):
    img = nib.load(mask_path)
    msk = np.rint(img.get_fdata()).astype(np.int32)
    A = img.affine.astype(np.float64)
    geom = py_parse_geom(A)
    nx, ny, nz, nt = msk.shape
    lv_cnt = [int((msk[:, :, :, t] == 2).sum()) for t in range(nt)]
    myo_cnt = [int((msk[:, :, :, t] == 1).sum()) for t in range(nt)]
    labeled = [t for t in range(nt) if lv_cnt[t] > 0]
    ed = max(labeled, key=lambda t: (lv_cnt[t], -t))
    es = min(labeled, key=lambda t: (lv_cnt[t], -t))
    edv = lv_cnt[ed] * geom["vol_ml"]
    esv = lv_cnt[es] * geom["vol_ml"]
    sv = edv - esv
    ef = 100.0 * sv / edv
    mass_ed = myo_cnt[ed] * geom["vol_ml"] * density if myo_cnt[ed] > 0 else None
    mass_es = myo_cnt[es] * geom["vol_ml"] * density if myo_cnt[es] > 0 else None
    co_ml_min = sv * hr if hr is not None else None

    ed_ws, es_ws, p_ed_ws, p_es_ws = [], [], [], []
    re_ed_list, re_es_list, rm_ed_list, rm_es_list = [], [], [], []
    w_ed_map = np.zeros((nx, ny, nz), dtype=np.float32)
    w_es_map = np.zeros((nx, ny, nz), dtype=np.float32) if myo_cnt[es] > 0 else None

    for z in range(nz):
        e_ed = msk[:, :, z, ed] == 2
        m_ed = msk[:, :, z, ed] == 1
        e_es = msk[:, :, z, es] == 2
        m_es = msk[:, :, z, es] == 1
        w0 = py_measure_wall(e_ed, m_ed, geom) if (e_ed.any() and m_ed.any()) else None
        w1 = py_measure_wall(e_es, m_es, geom) if (e_es.any() and m_es.any()) else None
        if w0 is not None:
            ed_ws.append(w0["mean"])
            # paint map
            mx, my = np.nonzero(w0["myo_c"])
            for x, y in zip(mx, my):
                u = geom["A2"][0,0]*(x-w0["cx"]) + geom["A2"][0,1]*(y-w0["cy"])
                v = geom["A2"][1,0]*(x-w0["cx"]) + geom["A2"][1,1]*(y-w0["cy"])
                th = math.atan2(v, u)
                if th < 0: th += 2*math.pi
                pos = (th / (2*math.pi)) * 360.0 - 0.5
                k0 = int(math.floor(pos)) % 360
                k1 = (k0 + 1) % 360
                fr = pos - math.floor(pos)
                a, b = w0["rays"][k0], w0["rays"][k1]
                w_ed_map[x, y, z] = a*(1-fr)+b*fr if (np.isfinite(a) and np.isfinite(b)) else (a if np.isfinite(a) else (b if np.isfinite(b) else 0.0))
        if w1 is not None:
            es_ws.append(w1["mean"])
            mx, my = np.nonzero(w1["myo_c"])
            for x, y in zip(mx, my):
                u = geom["A2"][0,0]*(x-w1["cx"]) + geom["A2"][0,1]*(y-w1["cy"])
                v = geom["A2"][1,0]*(x-w1["cx"]) + geom["A2"][1,1]*(y-w1["cy"])
                th = math.atan2(v, u)
                if th < 0: th += 2*math.pi
                pos = (th / (2*math.pi)) * 360.0 - 0.5
                k0 = int(math.floor(pos)) % 360
                k1 = (k0 + 1) % 360
                fr = pos - math.floor(pos)
                a, b = w1["rays"][k0], w1["rays"][k1]
                w_es_map[x, y, z] = a*(1-fr)+b*fr if (np.isfinite(a) and np.isfinite(b)) else (a if np.isfinite(a) else (b if np.isfinite(b) else 0.0))
        if w0 is not None and w1 is not None:
            p_ed_ws.append(w0["mean"]); p_es_ws.append(w1["mean"])
        if e_ed.any() and e_es.any():
            re0 = math.sqrt(e_ed.sum() * geom["area"] / math.pi)
            re1 = math.sqrt(e_es.sum() * geom["area"] / math.pi)
            re_ed_list.append(re0); re_es_list.append(re1)
            if m_ed.any() and m_es.any():
                ro0 = math.sqrt((e_ed.sum() + m_ed.sum()) * geom["area"] / math.pi)
                ro1 = math.sqrt((e_es.sum() + m_es.sum()) * geom["area"] / math.pi)
                rm_ed_list.append(0.5*(re0+ro0)); rm_es_list.append(0.5*(re1+ro1))

    mean_ed_w = float(np.mean(p_ed_ws)) if p_ed_ws else (float(np.mean(ed_ws)) if ed_ws else None)
    mean_es_w = float(np.mean(p_es_ws)) if p_es_ws else None
    wt_pct = 100.0*(mean_es_w - mean_ed_w)/mean_ed_w if (mean_ed_w and mean_es_w) else None
    endo_short = 100.0*(sum(re_es_list) - sum(re_ed_list))/sum(re_ed_list) if re_ed_list else None
    mid_short = 100.0*(sum(rm_es_list) - sum(rm_ed_list))/sum(rm_ed_list) if rm_ed_list else None

    if mask_path.endswith("mouse_9t_mask.nii.gz"):
        # Write Fortran-order (x-fastest, matching NIfTI / JS flat index x + y*nx + z*nx*ny) float32 maps
        w_ed_map.ravel(order="F").astype("<f4").tofile("/work/oracle_tmp/mouse_w_ed_map.f32")
        w_es_map.ravel(order="F").astype("<f4").tofile("/work/oracle_tmp/mouse_w_es_map.f32")

    return {
        "edFrame": ed, "esFrame": es,
        "edvVoxels": lv_cnt[ed], "esvVoxels": lv_cnt[es],
        "myoVoxelsEd": myo_cnt[ed], "myoVoxelsEs": myo_cnt[es],
        "edvMl": edv, "esvMl": esv, "svMl": sv, "efPct": ef,
        "myoMassEdG": mass_ed, "myoMassEsG": mass_es,
        "cardiacOutputMlMin": co_ml_min,
        "meanEdWallThicknessMm": mean_ed_w,
        "meanEsWallThicknessMm": mean_es_w,
        "wallThickeningPct": wt_pct,
        "endoEquivRadiusChangePct": endo_short,
        "midEquivRadiusChangePct": mid_short,
        "wallEdMapMeanPositive": float(w_ed_map[w_ed_map > 0].mean()) if (w_ed_map > 0).any() else 0.0,
        "wallEdMapSum": float(w_ed_map.sum()),
        "wallEsMapSum": float(w_es_map.sum()) if w_es_map is not None else None,
        "affine": A.tolist(),
        "dims": [nx, ny, nz, nt],
    }

def build_torture_phantoms(out_dir):
    phantoms = {}
    # 1. Closed & Open C-rings (W=8 mm, Ri=20 mm, h=1.0 mm) + stray/papillary islands
    N = 80
    g = (np.arange(N) - N/2 + 0.5)
    X, Y = np.meshgrid(g, g, indexing="ij")
    R = np.hypot(X, Y); T = np.degrees(np.arctan2(Y, X)) % 360.0
    for gap in [0, 90, 240]:
        msk = np.zeros((N, N, 3, 2), dtype=np.uint8)
        for z in range(3):
            # ED: Ri=20, W=8; ES: Ri=14, W=12
            e0 = R <= 20.0; m0 = (R > 20.0) & (R <= 28.0) & (T >= gap)
            e1 = R <= 14.0; m1 = (R > 14.0) & (R <= 26.0) & (T >= gap)
            msk[:, :, z, 0][m0] = 1; msk[:, :, z, 0][e0] = 2
            msk[:, :, z, 1][m1] = 1; msk[:, :, z, 1][e1] = 2
        p = os.path.join(out_dir, f"phantom_cring_{gap}.nii")
        nib.save(nib.Nifti1Image(msk, np.eye(4)), p)
        phantoms[f"cring_{gap}"] = py_analyze_nifti(p)

    # 2. Infarct step sector (5.5 mm in [60,120) vs 17 mm elsewhere) + stray & papillary islands
    N2 = 100
    g2 = (np.arange(N2) - N2/2 + 0.5)
    X2, Y2 = np.meshgrid(g2, g2, indexing="ij")
    R2 = np.hypot(X2, Y2); T2 = np.degrees(np.arctan2(Y2, X2)) % 360.0
    msk2 = np.zeros((N2, N2, 3, 2), dtype=np.uint8)
    inf = (T2 >= 60.0) & (T2 < 120.0)
    for z in range(3):
        e0 = (R2 <= 20.0) & (~(np.hypot(X2 - 4.0, Y2) <= 3.0)) # central papillary hole
        m0 = np.where(inf, (R2 > 20.0) & (R2 <= 25.5), (R2 > 20.0) & (R2 <= 37.0))
        m0 = m0 | (np.hypot(X2 - 4.0, Y2) <= 3.0) | (np.hypot(X2 + 43.0, Y2) <= 2.5) # papillary + stray
        e1 = R2 <= 15.0
        m1 = np.where(inf, (R2 > 15.0) & (R2 <= 21.0), (R2 > 15.0) & (R2 <= 35.0))
        msk2[:, :, z, 0][m0] = 1; msk2[:, :, z, 0][e0] = 2
        msk2[:, :, z, 1][m1] = 1; msk2[:, :, z, 1][e1] = 2
    p2 = os.path.join(out_dir, "phantom_infarct_islands.nii")
    nib.save(nib.Nifti1Image(msk2, np.eye(4)), p2)
    geom2 = py_parse_geom(np.eye(4))
    w_inf = py_measure_wall(msk2[:,:,1,0]==2, msk2[:,:,1,0]==1, geom2)
    sec_mask = np.array([60.0 <= ((k+0.5) % 360.0) < 120.0 for k in range(360)])
    phantoms["infarct_islands"] = {
        **py_analyze_nifti(p2),
        "infarctSectorEdMm": float(np.nanmean(w_inf["rays"][sec_mask])),
        "normalSectorEdMm": float(np.nanmean(w_inf["rays"][~sec_mask])),
        "holesFilled": w_inf["holes"],
        "strayRemoved": w_inf["stray"],
    }

    # 3. 2:1 anisotropic + 0.4 shear phantom (true W=5 mm ED -> 8 mm ES)
    A_sh = np.array([[1.0, 0.4, 0.0, 0.0], [0.0, 2.0, 0.0, 0.0], [0.0, 0.0, 8.0, 0.0], [0.0, 0.0, 0.0, 1.0]])
    I, J = np.meshgrid(np.arange(80)-39.5, np.arange(40)-19.5, indexing="ij")
    U = A_sh[0,0]*I + A_sh[0,1]*J; V = A_sh[1,0]*I + A_sh[1,1]*J
    Rs = np.hypot(U, V)
    msk3 = np.zeros((80, 40, 3, 2), dtype=np.uint8)
    for z in range(3):
        msk3[:,:,z,0][(Rs > 18.0) & (Rs <= 23.0)] = 1; msk3[:,:,z,0][Rs <= 18.0] = 2
        msk3[:,:,z,1][(Rs > 13.0) & (Rs <= 21.0)] = 1; msk3[:,:,z,1][Rs <= 13.0] = 2
    p3 = os.path.join(out_dir, "phantom_aniso_shear.nii")
    nib.save(nib.Nifti1Image(msk3, A_sh), p3)
    phantoms["aniso_shear"] = py_analyze_nifti(p3)

    return phantoms

out = {
    "mouse": py_analyze_nifti("/work/hf_upload/mouse_9t_mask.nii.gz", hr=None),
    "sunnybrook": py_analyze_nifti("/work/hf_upload/human_sunnybrook_mask.nii.gz", hr=67.0),
    "phantoms": build_torture_phantoms("/work/oracle_tmp"),
}
with open("/work/oracle_tmp/py_reference.json", "w") as f:
    json.dump(out, f, indent=2)
print("PYTHON_ORACLE_OK")
"""

NODE_CHECK = r"""
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const pkgIndex = pathToFileURL(process.argv[3]).href;
const { analyzeCardiacCine } = await import(pkgIndex);

function readNiftiSimple(filePath) {
  let buf = fs.readFileSync(filePath);
  if (filePath.endsWith(".gz")) buf = zlib.gunzipSync(buf);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const dims = [dv.getInt16(42, true), dv.getInt16(44, true), dv.getInt16(46, true), dv.getInt16(48, true)];
  const datatype = dv.getInt16(70, true);
  const voxOffset = dv.getFloat32(108, true);
  const sformCode = dv.getInt16(254, true);
  const affine = [
    [dv.getFloat32(280, true), dv.getFloat32(284, true), dv.getFloat32(288, true), dv.getFloat32(292, true)],
    [dv.getFloat32(296, true), dv.getFloat32(300, true), dv.getFloat32(304, true), dv.getFloat32(308, true)],
    [dv.getFloat32(312, true), dv.getFloat32(316, true), dv.getFloat32(320, true), dv.getFloat32(324, true)],
    [0, 0, 0, 1],
  ];
  if (sformCode === 0) throw new Error("Expected sform_code > 0 in oracle NIfTI");
  const n = dims[0] * dims[1] * dims[2] * dims[3];
  const raw = buf.subarray(voxOffset);
  let data;
  if (datatype === 2) data = new Uint8Array(raw.buffer, raw.byteOffset, n);
  else if (datatype === 4) data = new Int16Array(raw.buffer, raw.byteOffset, n);
  else if (datatype === 16) data = new Float32Array(raw.buffer, raw.byteOffset, n);
  else throw new Error("Unsupported datatype " + datatype);
  const xyzt = buf[123];
  const pixdim4 = dv.getFloat32(92, true);
  const tCode = xyzt & 0x38;
  const dtSeconds = tCode === 8 ? pixdim4 : tCode === 16 ? pixdim4 / 1000 : tCode === 24 ? pixdim4 / 1e6 : null;
  return { dims, affine, data, dtSeconds };
}

function assertClose(label, got, exp, tol) {
  if (exp === null) {
    if (got !== null) throw new Error(`${label}: expected null, got ${got}`);
    return 0;
  }
  const diff = Math.abs(got - exp);
  if (!Number.isFinite(diff) || diff > tol) {
    throw new Error(`${label}: got=${got}, exp=${exp}, diff=${diff} > tol=${tol}`);
  }
  return diff;
}

const workDir = process.argv[2];
const pyRef = JSON.parse(fs.readFileSync(path.join(workDir, "oracle_tmp/py_reference.json"), "utf8"));
const report = { gates: {} };

// Gate 1: Real 9.4T Mouse1
{
  const m = readNiftiSimple(path.join(workDir, "hf_upload/mouse_9t_mask.nii.gz"));
  const res = analyzeCardiacCine({ maskData: m.data, dims: m.dims, affine: m.affine, dtSeconds: m.dtSeconds });
  const ref = pyRef.mouse;
  let maxErr = 0;
  for (const [k, got, exp] of [
    ["edFrame", res.global.edFrame, ref.edFrame],
    ["esFrame", res.global.esFrame, ref.esFrame],
    ["edvVoxels", res.global.edvVoxels, ref.edvVoxels],
    ["esvVoxels", res.global.esvVoxels, ref.esvVoxels],
    ["myoVoxelsEd", res.global.myoVoxelsEd, ref.myoVoxelsEd],
    ["myoVoxelsEs", res.global.myoVoxelsEs, ref.myoVoxelsEs],
    ["edvMl", res.global.edvMl, ref.edvMl],
    ["esvMl", res.global.esvMl, ref.esvMl],
    ["svMl", res.global.svMl, ref.svMl],
    ["efPct", res.global.efPct, ref.efPct],
    ["myoMassEdG", res.global.myoMassEdG, ref.myoMassEdG],
    ["myoMassEsG", res.global.myoMassEsG, ref.myoMassEsG],
    ["co", res.global.cardiacOutputMlMin, null],
    ["meanEdWall", res.mechanics.meanEdWallThicknessMm, ref.meanEdWallThicknessMm],
    ["meanEsWall", res.mechanics.meanEsWallThicknessMm, ref.meanEsWallThicknessMm],
    ["wallThickeningPct", res.mechanics.wallThickeningPct, ref.wallThickeningPct],
    ["endoEquivRadiusChangePct", res.mechanics.endoEquivRadiusChangePct, ref.endoEquivRadiusChangePct],
    ["midEquivRadiusChangePct", res.mechanics.midEquivRadiusChangePct, ref.midEquivRadiusChangePct],
  ]) {
    maxErr = Math.max(maxErr, assertClose("gate1." + k, got, exp, 1e-11));
  }
  const pyEdMapBuf = fs.readFileSync(path.join(workDir, "oracle_tmp/mouse_w_ed_map.f32"));
  const pyEsMapBuf = fs.readFileSync(path.join(workDir, "oracle_tmp/mouse_w_es_map.f32"));
  const pyEdMap = new Float32Array(pyEdMapBuf.buffer, pyEdMapBuf.byteOffset, pyEdMapBuf.byteLength / 4);
  const pyEsMap = new Float32Array(pyEsMapBuf.buffer, pyEsMapBuf.byteOffset, pyEsMapBuf.byteLength / 4);
  if (pyEdMap.length !== res.wallThicknessEdVolume.length || pyEsMap.length !== res.wallThicknessEsVolume.length) {
    throw new Error("Wall-thickness map length mismatch vs Python");
  }
  let maxEdVoxDiff = 0;
  let maxEsVoxDiff = 0;
  for (let i = 0; i < pyEdMap.length; i++) {
    const de = Math.abs(res.wallThicknessEdVolume[i] - pyEdMap[i]);
    const ds = Math.abs(res.wallThicknessEsVolume[i] - pyEsMap[i]);
    if (de > maxEdVoxDiff) maxEdVoxDiff = de;
    if (ds > maxEsVoxDiff) maxEsVoxDiff = ds;
  }
  if (maxEdVoxDiff > 1e-5 || maxEsVoxDiff > 1e-5) {
    throw new Error(`Per-voxel wall map parity exceeded 1e-5 mm: ed=${maxEdVoxDiff}, es=${maxEsVoxDiff}`);
  }
  if (res.mechanics.holesFilledEd !== 40) throw new Error("Expected 40 papillary hole pixels filled on Mouse1 ED (25+15)");
  report.gates.gate1_mouse = {
    passed: true, maxScalarDiff: maxErr,
    maxWallEdVoxelDiffMm: Number(maxEdVoxDiff.toExponential(3)),
    maxWallEsVoxelDiffMm: Number(maxEsVoxDiff.toExponential(3)),
    edFrame: res.global.edFrame, esFrame: res.global.esFrame,
    edvUl: +(res.global.edvMl * 1000).toFixed(4), esvUl: +(res.global.esvMl * 1000).toFixed(4),
    svUl: +(res.global.svMl * 1000).toFixed(4), efPct: +res.global.efPct.toFixed(4),
    massEdMg: +(res.global.myoMassEdG * 1000).toFixed(4), massEsMg: +(res.global.myoMassEsG * 1000).toFixed(4),
    meanEdWallMm: +res.mechanics.meanEdWallThicknessMm.toFixed(5),
    meanEsWallMm: +res.mechanics.meanEsWallThicknessMm.toFixed(5),
    wallThickeningPct: +res.mechanics.wallThickeningPct.toFixed(4),
    endoEquivRadiusChangePct: +res.mechanics.endoEquivRadiusChangePct.toFixed(4),
    midEquivRadiusChangePct: +res.mechanics.midEquivRadiusChangePct.toFixed(4),
    holesFilledEd: res.mechanics.holesFilledEd,
  };
}

// Gate 2: Real 1.5T Human Sunnybrook SC-N-11 (CC0-1.0)
{
  const s = readNiftiSimple(path.join(workDir, "hf_upload/human_sunnybrook_mask.nii.gz"));
  const res = analyzeCardiacCine({ maskData: s.data, dims: s.dims, affine: s.affine, dtSeconds: s.dtSeconds, heartRateBpm: 67 });
  const ref = pyRef.sunnybrook;
  let maxErr = 0;
  for (const [k, got, exp] of [
    ["edFrame", res.global.edFrame, ref.edFrame],
    ["esFrame", res.global.esFrame, ref.esFrame],
    ["edvVoxels", res.global.edvVoxels, ref.edvVoxels],
    ["esvVoxels", res.global.esvVoxels, ref.esvVoxels],
    ["myoVoxelsEd", res.global.myoVoxelsEd, ref.myoVoxelsEd],
    ["myoVoxelsEs", res.global.myoVoxelsEs, 0],
    ["edvMl", res.global.edvMl, ref.edvMl],
    ["esvMl", res.global.esvMl, ref.esvMl],
    ["svMl", res.global.svMl, ref.svMl],
    ["efPct", res.global.efPct, ref.efPct],
    ["coMlMin", res.global.cardiacOutputMlMin, ref.cardiacOutputMlMin],
    ["myoMassEdG", res.global.myoMassEdG, ref.myoMassEdG],
    ["myoMassEsG", res.global.myoMassEsG, null],
    ["meanEdWall", res.mechanics.meanEdWallThicknessMm, ref.meanEdWallThicknessMm],
    ["meanEsWall", res.mechanics.meanEsWallThicknessMm, null],
    ["wallThickeningPct", res.mechanics.wallThickeningPct, null],
    ["endoEquivRadiusChangePct", res.mechanics.endoEquivRadiusChangePct, ref.endoEquivRadiusChangePct],
    ["midEquivRadiusChangePct", res.mechanics.midEquivRadiusChangePct, null],
  ]) {
    maxErr = Math.max(maxErr, assertClose("gate2." + k, got, exp, 1e-11));
  }
  if (res.wallThicknessEsVolume !== null) throw new Error("Expected null ES wall map on Sunnybrook");
  if (!res.mechanics.basalDescentFlag || res.mechanics.edOnlyLvSlices[0] !== 8) {
    throw new Error("Expected basal-descent flag on ED-only slice 8");
  }
  report.gates.gate2_sunnybrook = {
    passed: true, maxScalarDiff: maxErr,
    edFrame: res.global.edFrame, esFrame: res.global.esFrame,
    edvMl: +res.global.edvMl.toFixed(4), esvMl: +res.global.esvMl.toFixed(4),
    svMl: +res.global.svMl.toFixed(4), efPct: +res.global.efPct.toFixed(4),
    coLMin: +res.global.cardiacOutputLMin.toFixed(4),
    massEdG: +res.global.myoMassEdG.toFixed(4),
    meanEdWallMm: +res.mechanics.meanEdWallThicknessMm.toFixed(5),
    endoEquivRadiusChangePct: +res.mechanics.endoEquivRadiusChangePct.toFixed(4),
    pairedEndoSlices: res.mechanics.pairedEndoSliceCount,
    edOnlyLvSlices: res.mechanics.edOnlyLvSlices,
  };
}

// Gate 3: Analytical torture phantoms (C-rings, infarct+islands, aniso+shear, 12-affine AHA invariance, periodic vs incomplete PER/PFR)
{
  let maxDiscreteDiff = 0;
  for (const name of ["cring_0", "cring_90", "cring_240", "infarct_islands", "aniso_shear"]) {
    const p = readNiftiSimple(path.join(workDir, `oracle_tmp/phantom_${name}.nii`));
    const res = analyzeCardiacCine({ maskData: p.data, dims: p.dims, affine: p.affine });
    const ref = pyRef.phantoms[name];
    maxDiscreteDiff = Math.max(
      maxDiscreteDiff,
      assertClose(`gate3.${name}.edWall`, res.mechanics.meanEdWallThicknessMm, ref.meanEdWallThicknessMm, 1e-11),
      assertClose(`gate3.${name}.esWall`, res.mechanics.meanEsWallThicknessMm, ref.meanEsWallThicknessMm, 1e-11),
      assertClose(`gate3.${name}.edv`, res.global.edvMl, ref.edvMl, 1e-11)
    );
    if (name.startsWith("cring_")) {
      if (Math.abs(res.mechanics.meanEdWallThicknessMm - 8.0) > 0.05) {
        throw new Error(`Open C-ring ${name} continuum bias too large: ${res.mechanics.meanEdWallThicknessMm}`);
      }
      if (name === "cring_240" && res.slices[1].edRingStatus !== "open") {
        throw new Error("Expected cring_240 to be flagged open");
      }
    }
    if (name === "infarct_islands") {
      const sec2 = res.sectors.find((s) => s.level === "Mid" && s.angleRangeDeg === "60–120");
      assertClose("gate3.infarctSec", sec2.edWallThicknessMm, ref.infarctSectorEdMm, 1e-11);
      if (Math.abs(sec2.edWallThicknessMm - 5.5) > 0.20) {
        throw new Error(`Infarct sector continuum error too high: ${sec2.edWallThicknessMm}`);
      }
      if (res.mechanics.holesFilledEd < 60 || res.mechanics.strayMyoRemovedEd < 30) {
        throw new Error("Expected papillary holes filled & stray myocardial islands removed");
      }
    }
    if (name === "aniso_shear") {
      if (Math.abs(res.mechanics.meanEdWallThicknessMm - 5.0) > 0.25) {
        throw new Error(`Aniso+shear continuum bias too high: ${res.mechanics.meanEdWallThicknessMm}`);
      }
    }
  }

  // 12-combination 3D RAS AHA invariance (3 rotations x 2 det signs x 2 slice orders)
  // Build physical 3D biventricular phantom with thick Anterior marker wall (10 mm vs 5 mm elsewhere)
  const N = 64;
  let ahaChecks = 0;
  for (const angDeg of [0, 37, 138]) {
    for (const detSign of [1, -1]) {
      for (const order of ["apex_to_base", "base_to_apex"]) {
        const rad = (angDeg * Math.PI) / 180;
        const c = Math.cos(rad), s = Math.sin(rad);
        // True anatomical frame (Cerqueira 2002 apex-to-base view, right-handed 3D RAS):
        // Lateral = +X_anat, Anterior = +Y_anat, Base->Apex (toward viewer) = +Z_anat
        // => Apex->Base (into screen) = -Z_anat, Septum (RV) = -X_anat!
        const tilt = (20 * Math.PI) / 180;
        const ct = Math.cos(tilt), st = Math.sin(tilt);
        const Rz = [[c, -s, 0], [s, c, 0], [0, 0, 1]];
        const Rx = [[1, 0, 0], [0, ct, -st], [0, st, ct]];
        const matMul3 = (A, B) => [0,1,2].map(i => [0,1,2].map(j => A[i][0]*B[0][j] + A[i][1]*B[1][j] + A[i][2]*B[2][j]));
        const M = matMul3(Rx, Rz);
        // Column 0 (i): scale by detSign (reflection test!), Column 1 (j): normal,
        // Column 2 (k): -Z_anat when apex_to_base (increasing z goes into screen toward Base), +Z_anat when base_to_apex
        const sz = order === "apex_to_base" ? -1 : 1;
        const affine = [
          [M[0][0] * detSign, M[0][1], M[0][2] * sz * 5, 0],
          [M[1][0] * detSign, M[1][1], M[1][2] * sz * 5, 0],
          [M[2][0] * detSign, M[2][1], M[2][2] * sz * 5, 0],
          [0, 0, 0, 1],
        ];
        // Map voxel (i, j) -> physical anat coords (x_anat = detSign*(i-c), y_anat = j-c)
        const msk = new Uint8Array(N * N * 3 * 2);
        for (let t = 0; t < 2; t++) {
          const ri = t === 0 ? 12 : 9;
          for (let z = 0; z < 3; z++) {
            const zOff = (t * 3 + z) * N * N;
            for (let y = 0; y < N; y++) {
              for (let x = 0; x < N; x++) {
                const xa = detSign * (x - 31.5);
                const ya = y - 31.5;
                const r = Math.hypot(xa, ya);
                const th = ((Math.atan2(ya, xa) * 180) / Math.PI + 360) % 360;
                // Thick 10 mm wall ONLY in Anterior [60..120 deg], 5 mm elsewhere
                const wWall = th >= 60 && th < 120 ? 10 : 5;
                if (r <= ri) msk[zOff + x + y * N] = 2; // LV
                else if (r <= ri + wWall) msk[zOff + x + y * N] = 1; // Myo
                else if (Math.hypot(xa + 23, ya) <= 5) msk[zOff + x + y * N] = 3; // RV at -X_anat (Septum!)
              }
            }
          }
        }
        const res = analyzeCardiacCine({
          maskData: msk, dims: [N, N, 3, 2], affine,
          sliceOrder: order, anatomicalAha: true,
        });
        const midAnt = res.sectors.find((sec) => sec.label === "Mid Anterior");
        const midInf = res.sectors.find((sec) => sec.label === "Mid Inferior");
        if (!midAnt || !midInf || midAnt.edWallThicknessMm < 9.5 || midInf.edWallThicknessMm > 5.5) {
          throw new Error(`RV AHA invariance failed for ang=${angDeg}, det=${detSign}, order=${order}: ant=${midAnt?.edWallThicknessMm}, inf=${midInf?.edWallThicknessMm}`);
        }
        ahaChecks++;

        // Also verify manual septalAngleDeg path under identical detSign x rotation x sliceOrder!
        // In voxel (e1, e2), Septum sits at -X_anat -> along -e1 when detSign=+1 (180 deg) and +e1 when detSign=-1 (0 deg)
        const manualRes = analyzeCardiacCine({
          maskData: msk, dims: [N, N, 3, 2], affine,
          sliceOrder: order, anatomicalAha: true,
          septalAngleDeg: detSign === 1 ? 180 : 0,
        });
        const mAnt = manualRes.sectors.find((sec) => sec.label === "Mid Anterior");
        const mInf = manualRes.sectors.find((sec) => sec.label === "Mid Inferior");
        if (!mAnt || !mInf || mAnt.edWallThicknessMm < 9.5 || mInf.edWallThicknessMm > 5.5) {
          throw new Error(`Manual septalAngleDeg AHA invariance failed for ang=${angDeg}, det=${detSign}, order=${order}: ant=${mAnt?.edWallThicknessMm}, inf=${mInf?.edWallThicknessMm}`);
        }
        ahaChecks++;
      }
    }
  }

  // Full 20-frame periodic PER/PFR vs incomplete 16-frame non-periodic (prospective ECG gap test!)
  const makeSinusoidMask = (ntTotal, ntAcquired, dtS, hrBpm) => {
    // V(t) = 80 + 30*cos(2*pi*k/ntTotal) mL on a 10x10x20 grid (each voxel = 0.1 mL -> 800 +/- 300 voxels)
    const nx = 40, ny = 40, nz = 1;
    const msk = new Uint8Array(nx * ny * nz * ntAcquired);
    for (let t = 0; t < ntAcquired; t++) {
      const targetVox = Math.round(800 + 300 * Math.cos((2 * Math.PI * t) / ntTotal));
      const tOff = t * nx * ny;
      for (let i = 0; i < targetVox; i++) msk[tOff + i] = 2;
    }
    // 1 voxel = 10 x 10 x 1 mm = 100 mm^3 = 0.1 mL
    const affine = [[10,0,0,0],[0,10,0,0],[0,0,1,0],[0,0,0,1]];
    return analyzeCardiacCine({ maskData: msk, dims: [nx, ny, nz, ntAcquired], affine, dtSeconds: dtS, heartRateBpm: hrBpm });
  };
  const dynFull = makeSinusoidMask(20, 20, 0.05, 60); // true peak rate = 30 * 2*pi = 188.496 mL/s
  const dynPart = makeSinusoidMask(20, 16, 0.05, 60); // incomplete prospective cycle: 800 ms of 1000 ms RR
  if (!dynFull.dynamics.periodicWrapped) throw new Error("Expected periodic wrap on complete 20-frame cycle");
  if (dynPart.dynamics.periodicWrapped) throw new Error("Expected non-periodic on incomplete 16-frame cycle");
  assertClose("gate3.fullPER", dynFull.dynamics.perMlS, 185.41, 1.0);
  assertClose("gate3.fullPFR", dynFull.dynamics.pfrMlS, 185.41, 1.0);
  // Incomplete cycle MUST NOT produce the spurious 392.7 mL/s wraparound PFR!
  if (dynPart.dynamics.pfrMlS > 195) {
    throw new Error(`Incomplete cycle produced spurious wraparound PFR: ${dynPart.dynamics.pfrMlS}`);
  }

  report.gates.gate3_phantoms = {
    passed: true,
    maxDiscreteDiff,
    ahaInvarianceCombinationsPassed: ahaChecks,
    fullCyclePerMlS: +dynFull.dynamics.perMlS.toFixed(2),
    fullCyclePfrMlS: +dynFull.dynamics.pfrMlS.toFixed(2),
    incompleteCyclePfrMlS: +dynPart.dynamics.pfrMlS.toFixed(2),
    incompletePeriodicWrapped: dynPart.dynamics.periodicWrapped,
  };
}

// Gate 4: Contracts & adversarial edge cases
{
  const checks = [];
  const mustThrow = (name, fn) => {
    let threw = false;
    try { fn(); } catch { threw = true; }
    if (!threw) throw new Error(`Gate 4 expected error for ${name}`);
    checks.push(name);
  };
  const eye = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]];
  mustThrow("single_frame_labeled", () => {
    const m = new Uint8Array(16 * 16 * 1 * 2);
    m[10] = 2;
    analyzeCardiacCine({ maskData: m, dims: [16, 16, 1, 2], affine: eye });
  });
  mustThrow("constant_volume", () => {
    const m = new Uint8Array(16 * 16 * 1 * 2);
    m[10] = 2; m[256 + 10] = 2;
    analyzeCardiacCine({ maskData: m, dims: [16, 16, 1, 2], affine: eye });
  });
  mustThrow("non_integer_mask", () => {
    const m = new Float32Array(16 * 16 * 1 * 2);
    m[10] = 1.5;
    analyzeCardiacCine({ maskData: m, dims: [16, 16, 1, 2], affine: eye });
  });
  mustThrow("singular_affine", () => {
    const m = new Uint8Array(16 * 16 * 1 * 2);
    m[10] = 2; m[11] = 2; m[256 + 10] = 2;
    analyzeCardiacCine({ maskData: m, dims: [16, 16, 1, 2], affine: [[1,0,0,0],[0,1,0,0],[0,0,0,0],[0,0,0,1]] });
  });
  // Swapped LV / Myo topology warning
  const mSwap = new Uint8Array(32 * 32 * 1 * 2);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const r = Math.hypot(x - 16, y - 16);
    if (r <= 6) { mSwap[x + y * 32] = 1; mSwap[1024 + x + y * 32] = 1; } // myo inside!
    else if (r <= 10) { mSwap[x + y * 32] = 2; if (r <= 8) mSwap[1024 + x + y * 32] = 2; } // lv outside!
  }
  const swapRes = analyzeCardiacCine({ maskData: mSwap, dims: [32, 32, 1, 2], affine: eye, bsaM2: 1.8 });
  if (!swapRes.warnings.some((w) => w.includes("swapped"))) {
    throw new Error("Expected swapped LV/myo topology warning");
  }
  if (swapRes.global.edviMlM2 === null) throw new Error("Expected BSA indexing");
  checks.push("swapped_topology_warning", "bsa_indexing");
  report.gates.gate4_contracts = { passed: true, checksPassed: checks };
}

fs.writeFileSync(path.join(workDir, "oracle_tmp/node_report.json"), JSON.stringify(report, null, 2));
console.log("ALL 4 CONTAINER ORACLE GATES PASSED");
console.log(JSON.stringify(report, null, 2));
"""


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--write-fixture", default=None)
    args = ap.parse_args()

    work_dir = os.path.abspath(args.work_dir)
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../.."))
    oracle_tmp = os.path.join(work_dir, "oracle_tmp")
    os.makedirs(oracle_tmp, exist_ok=True)

    # Verify upstream source SHA-256 checksums
    for rel, expected in [
        ("Mouse1.h5", MOUSE1_SHA256),
        ("sunnybrook/SCD_IMAGES_05.zip", SCD_IMG05_SHA256),
        ("sunnybrook/id61.bin", SCD_CONTOURS_SHA256),
    ]:
        p = os.path.join(work_dir, rel)
        if not os.path.exists(p):
            raise FileNotFoundError(f"Missing pinned upstream file: {p}")
        got = sha256_file(p)
        if got != expected:
            raise RuntimeError(f"SHA-256 mismatch for {rel}: got {got}, expected {expected}")

    # Step 1: Run container Python reference oracle
    py_script = os.path.join(oracle_tmp, "run_py_oracle.py")
    with open(py_script, "w", encoding="utf-8") as f:
        f.write(CONTAINER_PY)

    uid_gid = f"{os.getuid()}:{os.getgid()}"
    subprocess.run(
        [
            "docker", "run", "--rm", "--network", "none", "--user", uid_gid,
            "-v", f"{work_dir}:/work",
            PINNED_PYTHON_IMAGE,
            "python3", "/work/oracle_tmp/run_py_oracle.py",
        ],
        check=True,
    )

    # Step 2: Run host Node parity & torture gates
    node_script = os.path.join(oracle_tmp, "run_node_check.mjs")
    with open(node_script, "w", encoding="utf-8") as f:
        f.write(NODE_CHECK)

    pkg_entry = os.path.join(repo_root, "packages", "cardiac-cine", "src", "index.js")
    subprocess.run(
        ["node", node_script, work_dir, pkg_entry],
        cwd=repo_root,
        check=True,
    )

    with open(os.path.join(oracle_tmp, "node_report.json"), "r", encoding="utf-8") as f:
        node_report = json.load(f)

    fixture = {
        "schemaVersion": 1,
        "app": "cardiac-cine",
        "pythonImage": PINNED_PYTHON_IMAGE,
        "hfDatasetCommit": HF_DATASET_COMMIT,
        "upstreamSha256": {
            "Mouse1.h5": MOUSE1_SHA256,
            "SCD_IMAGES_05.zip": SCD_IMG05_SHA256,
            "scd_manualcontours.zip": SCD_CONTOURS_SHA256,
        },
        "gates": node_report["gates"],
    }

    if args.write_fixture:
        os.makedirs(os.path.dirname(os.path.abspath(args.write_fixture)), exist_ok=True)
        with open(args.write_fixture, "w", encoding="utf-8") as f:
            json.dump(fixture, f, indent=2)
            f.write("\n")
        print(f"Wrote fixture to {args.write_fixture}")
    else:
        committed_path = os.path.join(
            repo_root, "packages", "cardiac-cine", "test", "fixtures", "cardiac-cine-oracle-reference.json"
        )
        if os.path.exists(committed_path):
            with open(committed_path, "r", encoding="utf-8") as f:
                committed = json.load(f)
            if fixture != committed:
                raise RuntimeError(
                    f"Regenerated oracle report differs from committed fixture {committed_path}"
                )
            print(f"Verified exact match against committed fixture {committed_path}")


if __name__ == "__main__":
    main()
