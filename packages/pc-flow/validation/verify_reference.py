#!/usr/bin/env python3
"""Self-contained container-oracle verification suite for @neurodesk/pc-flow.

Runs on host Python (stdlib only), invokes:
  1. Pinned Docker image `python@sha256:5b5fe805...` with `numpy==2.2.4`,
     `scipy==1.15.2`, `nibabel==5.3.2` for NIfTI decoding & independent Python
     reference calculations.
  2. Host Node.js running `@neurodesk/pc-flow` and `@neurodesk/carotid-flow`.

Verifies SHA-256 of every pinned HF example and upstream PCMCalculator CSV.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import urllib.request
from pathlib import Path

PYTHON_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
HF_COMMIT = "5e761108b54e15077da78ae7d1b11adf137e0c37"
UPSTREAM_COMMIT = "4e47bff20d0a7818a7d0402bf2b54ac148a57ab8"

PINNED_FILES = {
    "neck_pc_velocity.nii.gz": {
        "url": f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/pc-flow/examples/neck_pc_velocity.nii.gz",
        "sha256": "d3ccb40d7d2ea6ed045f4f7616a5e1e7a529b9327dd1d170bc7ccdb2bb9cbff7",
    },
    "neck_pc_modulus.nii.gz": {
        "url": f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/pc-flow/examples/neck_pc_modulus.nii.gz",
        "sha256": "f3f9b7c00cb57c758db9463abe087c62ae4d2441c598d2f62f33af4c72b69893",
    },
    "neck_pc_carotid_roi4d.nii.gz": {
        "url": f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/pc-flow/examples/neck_pc_carotid_roi4d.nii.gz",
        "sha256": "3dd53f0301945f0fa32ac8f6b98b64bab3cfedb35b620cc04755a918b556dd44",
    },
    "PCMTest_ph_Flow_data.csv": {
        "url": f"https://raw.githubusercontent.com/MarkVestergaard/PCMCalculator/{UPSTREAM_COMMIT}/Test/Output/PCMTest_ph_Flow_data.csv",
        "sha256": "d355410ba4cd3f5602005f04d1d271ef17a207d714d69f567bf6977ab151e89c",
    },
}

INNER_PREP_SCRIPT = r"""
import json
from pathlib import Path
import nibabel as nib
import numpy as np

work = Path("/work")
ph_img = nib.load(str(work / "neck_pc_velocity.nii.gz"))
mod_img = nib.load(str(work / "neck_pc_modulus.nii.gz"))
roi_img = nib.load(str(work / "neck_pc_carotid_roi4d.nii.gz"))

ph_xyt = np.asarray(ph_img.dataobj, dtype=np.float64)[:, :, 0, :]
mod_xyt = np.asarray(mod_img.dataobj, dtype=np.float64)[:, :, 0, :]
roi_xyt = np.asarray(roi_img.dataobj, dtype=np.uint16)[:, :, 0, :]
nx, ny, nt = ph_xyt.shape
aff = ph_img.affine.astype(np.float64)
pixel_area_mm2 = float(np.linalg.norm(np.cross(aff[:3, 0], aff[:3, 1])))

ph_tyx = np.ascontiguousarray(np.transpose(ph_xyt, (2, 1, 0)))
mod_tyx = np.ascontiguousarray(np.transpose(mod_xyt, (2, 1, 0)))
roi_tyx = np.ascontiguousarray(np.transpose(roi_xyt, (2, 1, 0)))

bins = work / "bins"
bins.mkdir(parents=True, exist_ok=True)
ph_tyx.tofile(bins / "ph.f64")
mod_tyx.tofile(bins / "mod.f64")
roi_tyx.tofile(bins / "roi.u16")

rng = np.random.default_rng(42)

# Gate 2b: Full-FOV 2D quadratic surface recovery (32x32x12)
qnx, qny, qnt = 32, 32, 12
yy, xx = np.mgrid[0:qny, 0:qnx]
q_mod = np.full((qnt, qny, qnx), 100.0, dtype=np.float64)
q_roi = np.zeros((qny, qnx), dtype=np.uint16)
q_roi[14:18, 14:18] = 1
true_bg = (
    0.8
    + 1.2 * ((xx - 15.5) / 15.5)
    - 0.9 * ((yy - 15.5) / 15.5)
    + 0.7 * ((xx - 15.5) / 15.5) ** 2
    - 0.5 * ((xx - 15.5) / 15.5) * ((yy - 15.5) / 15.5)
    + 0.4 * ((yy - 15.5) / 15.5) ** 2
)
q_ph = np.broadcast_to(true_bg[None, :, :], (qnt, qny, qnx)).copy()
t_wave = 30.0 + 15.0 * np.sin(2 * np.pi * np.arange(qnt) / qnt)
for t in range(qnt):
    q_ph[t, q_roi == 1] += t_wave[t]
(bins / "quad.json").write_text(json.dumps({
    "nx": qnx, "ny": qny, "nt": qnt,
    "expectedMeanFlow": float(np.mean(t_wave) * int(np.sum(q_roi == 1)) * 0.6),
    "ph": q_ph.ravel().tolist(), "mod": q_mod.ravel().tolist(), "roi": q_roi.ravel().tolist(),
}))

# Gate 2c: 10% steady-flow contamination at +8 cm/s on +1.5 cm/s static background
cnx, cny, cnt = 40, 40, 12
c_mod = np.full((cnt, cny, cnx), 100.0, dtype=np.float64)
c_roi = np.zeros((cny, cnx), dtype=np.uint16)
c_roi[18:22, 18:22] = 1
c_ph = np.full((cnt, cny, cnx), 1.5, dtype=np.float64)
c_ph[:, 0:4, :] = 1.5 + 8.0
for t in range(cnt):
    c_ph[t, c_roi == 1] = 1.5 + 25.0 + 10.0 * np.sin(2 * np.pi * t / cnt)
(bins / "contam.json").write_text(json.dumps({
    "nx": cnx, "ny": cny, "nt": cnt,
    "ph": c_ph.ravel().tolist(), "mod": c_mod.ravel().tolist(), "roi": c_roi.ravel().tolist(),
}))

# Gate 2d: Extrapolation guard cases (100x3 strip and 8x8 patch with 0.92 cm/s noise)
strip_cases = []
for cname, mask_fn in [
    ("thin_strip_100x3", lambda Y, X: (Y >= 10) & (Y < 13) & (X >= 0) & (X < 100)),
    ("small_patch_8x8", lambda Y, X: (Y >= 5) & (Y < 13) & (X >= 5) & (X < 13)),
]:
    snx, sny, snt = 100, 80, 8
    sy_g, sx_g = np.mgrid[0:sny, 0:snx]
    sm = np.zeros((snt, sny, snx), dtype=np.float64)
    tissue_c = mask_fn(sy_g, sx_g)
    sroi = np.zeros((sny, snx), dtype=np.uint16)
    sroi[60:64, 50:54] = 1
    sm[:, tissue_c | (sroi == 1)] = 100.0
    sph = np.zeros((snt, sny, snx), dtype=np.float64)
    noise_static = rng.normal(0.0, 0.92, size=(sny, snx))
    for t in range(snt):
        sph[t, tissue_c] = noise_static[tissue_c]
        sph[t, sroi == 1] = 20.0 + 10.0 * np.sin(2 * np.pi * t / snt)
    strip_cases.append({
        "name": cname, "nx": snx, "ny": sny, "nt": snt,
        "ph": sph.ravel().tolist(), "mod": sm.ravel().tolist(), "roi": sroi.ravel().tolist(),
    })
(bins / "strip.json").write_text(json.dumps({"cases": strip_cases}))

# Gate 3b: Synthetic 2D parabolic vessels (peak 2.4*VENC = 240 cm/s)
unx, uny, unt = 32, 32, 28
uy, ux = np.mgrid[0:uny, 0:unx]
ur = np.sqrt((uy - 16.0) ** 2 + (ux - 16.0) ** 2)
prof = np.clip(1.0 - (ur / 6.0) ** 2, 0.0, 1.0)
uroi = (ur < 5.5).astype(np.uint16)
umod = np.full((unt, uny, unx), 100.0, dtype=np.float64)
t_arr = np.arange(unt)
syn_cases = []
for cname, base, amp in [
    ("parabolic_130_110cos_peak240", 130.0, 110.0),
    ("parabolic_180_60cos_diastole120", 180.0, 60.0),
]:
    tv = (base + amp * np.cos(2 * np.pi * t_arr / unt))[:, None, None] * prof[None, :, :]
    rew = ((tv + 100.0) % 200.0) - 100.0
    syn_cases.append({
        "name": cname, "nx": unx, "ny": uny, "nt": unt, "venc": 100.0,
        "trueV": tv.ravel().tolist(), "rew": rew.ravel().tolist(),
        "mod": umod.ravel().tolist(), "roi": uroi.ravel().tolist(),
    })
(bins / "syn.json").write_text(json.dumps({"cases": syn_cases}))

meta = {
    "nx": nx, "ny": ny, "nt": nt,
    "pixelAreaMm2": pixel_area_mm2,
    "affine": aff.tolist(),
    "maxAbsPh": float(np.max(np.abs(ph_tyx))),
}
(bins / "meta.json").write_text(json.dumps(meta))
"""

INNER_VERIFY_SCRIPT = r"""
import csv
import json
from pathlib import Path
import numpy as np
from scipy import ndimage

work = Path("/work")
bins = work / "bins"
meta = json.loads((bins / "meta.json").read_text())
js = json.loads((bins / "js_results.json").read_text())
quad_in = json.loads((bins / "quad.json").read_text())

nx, ny, nt = meta["nx"], meta["ny"], meta["nt"]
pixel_area_mm2 = meta["pixelAreaMm2"]
ph_tyx = np.fromfile(bins / "ph.f64", dtype=np.float64).reshape(nt, ny, nx)
mod_tyx = np.fromfile(bins / "mod.f64", dtype=np.float64).reshape(nt, ny, nx)
roi_tyx = np.fromfile(bins / "roi.u16", dtype=np.uint16).reshape(nt, ny, nx)

# GATE 1: Upstream CSV + Independent Float64 Oracle
with (work / "PCMTest_ph_Flow_data.csv").open("r", encoding="utf-8") as fh:
    csv_rows = list(csv.DictReader(fh))
assert len(csv_rows) == nt

pcm_scale = 100.0 / meta["maxAbsPh"]
py_q = np.array([float(np.sum(ph_tyx[t][roi_tyx[t] == 1]) * pixel_area_mm2 * 0.6) for t in range(nt)])
py_a = np.array([float(np.sum(roi_tyx[t] == 1) * pixel_area_mm2) for t in range(nt)])
py_v = np.array([float(np.mean(ph_tyx[t][roi_tyx[t] == 1])) for t in range(nt)])

js_wf = js["g1"]["vessel"]["waveform"]
js_q = np.array(js_wf["flowMlMin"])
js_a = np.array(js_wf["areaMm2"])
js_v = np.array(js_wf["meanVelocityCmS"])

g1_py_max_dq = float(np.max(np.abs(js_q - py_q)))
g1_py_max_da = float(np.max(np.abs(js_a - py_a)))
g1_py_max_dv = float(np.max(np.abs(js_v - py_v)))
assert g1_py_max_dq < 1e-12, f"Gate 1 Float64 dQ={g1_py_max_dq}"
assert g1_py_max_da < 1e-12, f"Gate 1 Float64 dA={g1_py_max_da}"
assert g1_py_max_dv < 1e-12, f"Gate 1 Float64 dV={g1_py_max_dv}"

csv_q = np.array([float(r["Flow"]) for r in csv_rows])
csv_v = np.array([float(r["Velocity"]) for r in csv_rows])
csv_a = np.array([float(r["CSarea"]) for r in csv_rows])
g1_csv_max_dq = float(np.max(np.abs(js_q * pcm_scale - csv_q)))
g1_csv_max_dv = float(np.max(np.abs(js_v * pcm_scale - csv_v)))
g1_csv_max_da = float(np.max(np.abs(js_a - csv_a)))
assert g1_csv_max_dq < 1e-4, f"Gate 1 CSV dQ={g1_csv_max_dq}"
assert g1_csv_max_dv < 1e-5, f"Gate 1 CSV dV={g1_csv_max_dv}"
assert g1_csv_max_da < 1e-5, f"Gate 1 CSV dA={g1_csv_max_da}"

# GATE 2: Background Offset Correction + Contamination & Extrapolation Guards
mag_mean = np.mean(mod_tyx, axis=0)
pos_mag = np.sort(mag_mean[mag_mean > 0])
p95 = pos_mag[int(np.floor(0.95 * (pos_mag.size - 1)))]
tissue = mag_mean > 0.15 * p95
v_mean_raw = np.mean(ph_tyx, axis=0)
t_std_raw = np.std(ph_tyx, axis=0)
roi_union = np.any(roi_tyx > 0, axis=0)

t_flat = np.flatnonzero(tissue.ravel())
order_sd = np.argsort(t_std_raw.ravel()[t_flat], kind="mergesort")
low_sd = t_flat[order_sd[: int(np.floor(0.60 * t_flat.size))]]
roi_flat = roi_union.ravel()
p1_idx = low_sd[~roi_flat[low_sd]]

def two_pass_static_and_fit(cand_idx, deg, supp_mask):
    cy, cx = np.unravel_index(cand_idx, (ny, nx))
    xm1, ym1 = float(np.mean(cx)), float(np.mean(cy))
    xs1 = max(float(np.max(np.abs(cx - xm1))), 1.0)
    ys1 = max(float(np.max(np.abs(cy - ym1))), 1.0)
    u1, w1 = (cx - xm1) / xs1, (cy - ym1) / ys1
    wt1 = mag_mean[cy, cx] ** 2
    wt1 /= np.mean(wt1)
    sw1 = np.sqrt(wt1)
    cols1 = [np.ones(u1.size)]
    if deg >= 1:
        cols1.extend([u1, w1])
    if deg >= 2:
        cols1.extend([u1 * u1, u1 * w1, w1 * w1])
    A1 = np.column_stack(cols1)
    b1, *_ = np.linalg.lstsq(A1 * sw1[:, None], v_mean_raw[cy, cx] * sw1, rcond=None)
    pred1 = A1 @ b1
    keep = np.abs(v_mean_raw[cy, cx] - pred1) <= 5.0
    st_idx = cand_idx[keep]
    st_mask = np.zeros(nx * ny, dtype=bool)
    st_mask[st_idx] = True
    st_mask = st_mask.reshape(ny, nx)
    sy, sx = np.where(st_mask)
    xm, ym = float(np.mean(sx)), float(np.mean(sy))
    xs = max(float(np.max(np.abs(sx - xm))), 1.0)
    ys = max(float(np.max(np.abs(sy - ym))), 1.0)
    u, wc = (sx - xm) / xs, (sy - ym) / ys
    wt = mag_mean[sy, sx] ** 2
    wt /= np.mean(wt)
    sw = np.sqrt(wt)
    cols = [np.ones(u.size)]
    if deg >= 1:
        cols.extend([u, wc])
    if deg >= 2:
        cols.extend([u * u, u * wc, wc * wc])
    A = np.column_stack(cols)
    beta, *_ = np.linalg.lstsq(A * sw[:, None], v_mean_raw[sy, sx] * sw, rcond=None)
    gy, gx = np.mgrid[0:ny, 0:nx]
    gu, gw = (gx - xm) / xs, (gy - ym) / ys
    py_surf = np.zeros((ny, nx), dtype=np.float64)
    py_surf[supp_mask] = beta[0]
    if deg >= 1:
        py_surf[supp_mask] += beta[1] * gu[supp_mask] + beta[2] * gw[supp_mask]
    if deg >= 2:
        py_surf[supp_mask] += beta[3] * gu[supp_mask] ** 2 + beta[4] * gu[supp_mask] * gw[supp_mask] + beta[5] * gw[supp_mask] ** 2
    return st_mask, py_surf

g2_report = {}
supp_roi = tissue | roi_union
for ord_name, deg in [("constant", 0), ("linear", 1), ("quadratic", 2)]:
    py_static, py_surf = two_pass_static_and_fit(p1_idx, deg, supp_roi)
    js_bg = np.fromfile(bins / f"bg_{ord_name}.f64", dtype=np.float64).reshape(ny, nx)
    js_st = np.fromfile(bins / f"st_{ord_name}.u8", dtype=np.uint8).reshape(ny, nx).astype(bool)
    mask_diffs = int(np.sum(js_st != py_static))
    max_surf_diff = float(np.max(np.abs(js_bg - py_surf)))
    assert mask_diffs == 0, f"Gate 2 {ord_name}: mask_diffs={mask_diffs}"
    assert max_surf_diff < 1e-11, f"Gate 2 {ord_name}: max_surf_diff={max_surf_diff}"
    g2_report[ord_name] = {
        "staticPixelCount": int(np.sum(py_static)),
        "maskDiffs": mask_diffs,
        "maxSurfaceDiffCmS": max_surf_diff,
        "meanFlowMlMin": js["g2Real"][ord_name]["vessel"]["meanFlowMlMin"],
        "meanAreaMm2": js["g2Real"][ord_name]["vessel"]["meanAreaMm2"],
        "peakPositiveVelocityCmS": js["g2Real"][ord_name]["vessel"]["peakPositiveVelocityCmS"],
        "flowPulsatilityIndex": js["g2Real"][ord_name]["vessel"]["flowPulsatilityIndex"],
        "flowResistiveIndex": js["g2Real"][ord_name]["vessel"]["flowResistiveIndex"],
        "meanBgAtRoiCmS": js["g2Real"][ord_name]["vessel"]["meanBackgroundOffsetCmS"],
        "maxPredSeCmS": js["g2Real"][ord_name]["background"]["maxPredSeCmS"],
    }

quad_flow_err = abs(js["g2Quad"]["vessel"]["meanFlowMlMin"] - quad_in["expectedMeanFlow"])
assert quad_flow_err < 1e-10, f"Gate 2b quad_flow_err={quad_flow_err}"
contam_bg_err = abs(js["g2Contam"]["vessel"]["meanBackgroundOffsetCmS"] - 1.5)
assert contam_bg_err < 1e-12, f"Gate 2c contam_bg_err={contam_bg_err}"
for item in js["g2Strip"]:
    assert item["background"]["downgraded"], f"Gate 2d {item['name']} not downgraded"
    assert item["background"]["appliedOrder"] in ("constant", "none"), f"Gate 2d {item['name']} applied {item['background']['appliedOrder']}"

# GATE 3: 2D + Temporal Phase Unwrapping
for key in ("100", "45", "40", "35"):
    res = js["g3Real"][key]
    assert res["maxRoiErr"] < 1e-11, f"Gate 3 VENC={key}: maxRoiErr={res['maxRoiErr']}"
    assert res["loopFailedPixelsInRoi"] == 0, f"Gate 3 VENC={key}: loopFailed={res['loopFailedPixelsInRoi']}"
assert js["g3Real"]["30"]["loopFailedPixelsInRoi"] > 0, "Gate 3 VENC=30 must flag loop failures"
for c in js["g3Syn"]:
    assert c["maxErr"] < 1e-12, f"Gate 3 syn {c['name']}: maxErr={c['maxErr']}"
    assert c["unwrap"]["loopFailedPixelCount"] == 0

# GATE 4: Sign-Separated Auto-Detection + carotid-flow Cross-Check
_, asurf = two_pass_static_and_fit(low_sd, 1, tissue)
vel_auto = ph_tyx - asurf[None, :, :]
vm_auto = np.mean(vel_auto, axis=0)
vrms_auto = np.sqrt(np.mean(vel_auto ** 2, axis=0))
vdiff_auto = np.roll(vel_auto, -1, axis=0) - vel_auto
vrough_auto = np.divide(np.sqrt(np.mean(vdiff_auto ** 2, axis=0)), vrms_auto, out=np.full_like(vrms_auto, np.inf), where=vrms_auto > 1e-12)
cand = tissue & (vrms_auto >= 15.0) & (vrough_auto <= 1.05)
struct8 = np.ones((3, 3), dtype=int)
py_comps = []
for s_mask in (cand & (vm_auto >= 0), cand & (vm_auto < 0)):
    lbl, nlbl = ndimage.label(s_mask, structure=struct8)
    for k in range(1, nlbl + 1):
        comp = lbl == k
        npx = int(np.sum(comp))
        area = npx * pixel_area_mm2
        if area < 4.0:
            continue
        comp_rough = np.sort(vrough_auto[comp])
        if comp_rough[comp_rough.size >> 1] > 0.85:
            continue
        q_mean = float(np.mean([np.sum(vel_auto[t, comp]) * pixel_area_mm2 * 0.6 for t in range(nt)]))
        first_idx = int(np.flatnonzero(comp.ravel())[0])
        py_comps.append((abs(q_mean), area, -first_idx, q_mean, comp))
py_comps.sort(reverse=True)
py_mask = np.zeros((ny, nx), dtype=np.uint16)
for idx_v, (_, _, _, _, comp) in enumerate(py_comps[:12], 1):
    py_mask[comp] = idx_v

js_auto_mask = np.fromfile(bins / "auto_mask.u16", dtype=np.uint16).reshape(ny, nx)
auto_mask_diffs = int(np.sum(js_auto_mask != py_mask))
assert auto_mask_diffs == 0, f"Gate 4 mask diffs={auto_mask_diffs}"
assert len(js["g4Auto"]["vessels"]) == len(py_comps)
max_auto_dq = max(abs(js["g4Auto"]["vessels"][i]["meanFlowMlMin"] - py_comps[i][3]) for i in range(len(py_comps)))
assert max_auto_dq < 1e-11

# Match left and right carotids by highest waveform correlation among positive-flow vessels
cf_left = np.array(js["carotidFlow"]["leftCurve"])
cf_right = np.array(js["carotidFlow"]["rightCurve"])
pos_vessels = [v for v in js["g4Auto"]["vessels"] if v["meanFlowMlMin"] > 0]
best_left = max(pos_vessels, key=lambda v: float(np.corrcoef(cf_left, v["waveform"]["flowMlMin"])[0, 1]))
best_right = max(pos_vessels, key=lambda v: float(np.corrcoef(cf_right, v["waveform"]["flowMlMin"])[0, 1]))
assert best_left["labelId"] != best_right["labelId"], "Carotid-flow L/R matched same auto vessel"
r_left = float(np.corrcoef(cf_left, best_left["waveform"]["flowMlMin"])[0, 1])
r_right = float(np.corrcoef(cf_right, best_right["waveform"]["flowMlMin"])[0, 1])
assert r_left > 0.995 and r_right > 0.995

report = {
    "pixelAreaMm2": pixel_area_mm2,
    "pcmScaleFactor": pcm_scale,
    "gate1": {
        "uncorrectedMeanFlowMlMin": js["g1"]["vessel"]["meanFlowMlMin"],
        "uncorrectedMeanAreaMm2": js["g1"]["vessel"]["meanAreaMm2"],
        "uncorrectedPeakVelocityCmS": js["g1"]["vessel"]["peakPositiveVelocityCmS"],
        "uncorrectedFlowPI": js["g1"]["vessel"]["flowPulsatilityIndex"],
        "uncorrectedFlowRI": js["g1"]["vessel"]["flowResistiveIndex"],
        "float64MaxFlowDiffMlMin": g1_py_max_dq,
        "csvReconciledMaxFlowDiffMlMin": g1_csv_max_dq,
        "csvReconciledMaxVelDiffCmS": g1_csv_max_dv,
        "csvReconciledMaxAreaDiffMm2": g1_csv_max_da,
        "upstreamCsvMeanFlowMlMin": float(np.mean(csv_q)),
    },
    "gate2": {
        "real": g2_report,
        "syntheticQuadraticFlowErrMlMin": quad_flow_err,
        "steadyContaminationOffsetErrCmS": contam_bg_err,
        "extrapolationGuards": [
            {
                "name": item["name"],
                "requestedOrder": item["background"]["requestedOrder"],
                "appliedOrder": item["background"]["appliedOrder"],
                "downgraded": item["background"]["downgraded"],
            }
            for item in js["g2Strip"]
        ],
    },
    "gate3": {
        "realRewrap": {
            k: {
                "meanFlowMlMin": js["g3Real"][k]["meanFlowMlMin"],
                "maxRoiErrCmS": js["g3Real"][k]["maxRoiErr"],
                "anchorFrame": js["g3Real"][k]["unwrap"]["anchorFrame"],
                "unwrappedPixelCount": js["g3Real"][k]["unwrap"]["unwrappedPixelCount"],
                "loopFailedPixelsInRoi": js["g3Real"][k]["loopFailedPixelsInRoi"],
            }
            for k in ("100", "45", "40", "35", "30")
        },
        "syntheticParabolic": [
            {
                "name": c["name"],
                "maxErrCmS": c["maxErr"],
                "anchorFrame": c["unwrap"]["anchorFrame"],
                "loopFailedPixelCount": c["unwrap"]["loopFailedPixelCount"],
            }
            for c in js["g3Syn"]
        ],
    },
    "gate4": {
        "vesselCount": len(py_comps),
        "maskDiffPixels": auto_mask_diffs,
        "maxFlowDiffMlMin": max_auto_dq,
        "vessels": [
            {
                "labelId": v["labelId"],
                "dominantDirection": v["dominantDirection"],
                "meanFlowMlMin": v["meanFlowMlMin"],
                "meanAreaMm2": v["meanAreaMm2"],
                "peakSpeedCmS": v["peakSpeedCmS"],
                "flowPulsatilityIndex": v["flowPulsatilityIndex"],
                "flowResistiveIndex": v["flowResistiveIndex"],
            }
            for v in js["g4Auto"]["vessels"]
        ],
        "carotidFlowCrossCheck": {
            "leftMeanFlowCarotidFlowMlMin": js["carotidFlow"]["leftMeanFlow"],
            "rightMeanFlowCarotidFlowMlMin": js["carotidFlow"]["rightMeanFlow"],
            "leftWaveformCorr": r_left,
            "rightWaveformCorr": r_right,
        },
    },
}
(bins / "report.json").write_text(json.dumps(report, indent=2))
print(f"[PASS] Gate 1: Float64 max|dQ|={g1_py_max_dq:.2e}, CSV reconciled max|dQ|={g1_csv_max_dq:.2e} mL/min, max|dV|={g1_csv_max_dv:.2e} cm/s, max|dA|={g1_csv_max_da:.2e} mm²")
print(f"[PASS] Gate 2: static={g2_report['linear']['staticPixelCount']} px (0 mask diffs), max|dSurf|={max(v['maxSurfaceDiffCmS'] for v in g2_report.values()):.2e} cm/s, synQuadErr={quad_flow_err:.2e}, contamErr={contam_bg_err:.2e}, guards downgraded={len(js['g2Strip'])}/2")
print(f"[PASS] Gate 3: real re-wrap VENC 45/40/35 maxRoiErr={max(js['g3Real'][k]['maxRoiErr'] for k in ('45','40','35')):.2e}, VENC 30 flagged={js['g3Real']['30']['loopFailedPixelsInRoi']} px, syn peak 2.4xVENC maxErr={max(c['maxErr'] for c in js['g3Syn']):.2e}")
print(f"[PASS] Gate 4: {len(py_comps)} vessels (0 mask diffs, max|dQ|={max_auto_dq:.2e}), carotid-flow corr L={r_left:.6f} ({js['carotidFlow']['leftMeanFlow']:.2f} vs {best_left['meanFlowMlMin']:.2f}), R={r_right:.6f} ({js['carotidFlow']['rightMeanFlow']:.2f} vs {best_right['meanFlowMlMin']:.2f})")
"""

NODE_RUNNER = r"""
import fs from 'node:fs';
import path from 'node:path';
import { analyzePcFlow } from './packages/pc-flow/src/index.js';
import { detectCarotids } from './packages/carotid-flow/src/carotid.js';

const binsDir = process.argv[1];
const meta = JSON.parse(fs.readFileSync(path.join(binsDir, 'meta.json'), 'utf8'));
const { nx, ny, nt, pixelAreaMm2, affine } = meta;

const loadF64 = (p) => {
  const buf = fs.readFileSync(p);
  return new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
};
const loadU16 = (p) => {
  const buf = fs.readFileSync(p);
  return new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
};

const ph = loadF64(path.join(binsDir, 'ph.f64'));
const mod = loadF64(path.join(binsDir, 'mod.f64'));
const roi = loadU16(path.join(binsDir, 'roi.u16'));

const g1 = analyzePcFlow({
  rawPhase: ph, magnitude: mod, roiMask: roi, isDynamicRoi: true,
  nx, ny, nt, pixelAreaMm2, phaseEncoding: 'cm_s', vencCmS: 100,
  backgroundOrder: 'none', unwrapAliasing: false, rrIntervalMs: 1000,
});

const g2Real = {};
for (const order of ['constant', 'linear', 'quadratic']) {
  const r = analyzePcFlow({
    rawPhase: ph, magnitude: mod, roiMask: roi, isDynamicRoi: true,
    nx, ny, nt, pixelAreaMm2, phaseEncoding: 'cm_s', vencCmS: 100,
    backgroundOrder: order, unwrapAliasing: false, rrIntervalMs: 1000,
  });
  fs.writeFileSync(path.join(binsDir, `bg_${order}.f64`), Buffer.from(r.maps.backgroundSurfaceF64.buffer, r.maps.backgroundSurfaceF64.byteOffset, r.maps.backgroundSurfaceF64.byteLength));
  fs.writeFileSync(path.join(binsDir, `st_${order}.u8`), Buffer.from(r.maps.staticTissueMask.buffer, r.maps.staticTissueMask.byteOffset, r.maps.staticTissueMask.byteLength));
  g2Real[order] = { background: r.background, vessel: r.vessels[0] };
}

const quadIn = JSON.parse(fs.readFileSync(path.join(binsDir, 'quad.json'), 'utf8'));
const g2Quad = analyzePcFlow({
  rawPhase: new Float64Array(quadIn.ph), magnitude: new Float64Array(quadIn.mod),
  roiMask: new Uint16Array(quadIn.roi), isDynamicRoi: false,
  nx: quadIn.nx, ny: quadIn.ny, nt: quadIn.nt,
  pixelAreaMm2: 1.0, phaseEncoding: 'cm_s', vencCmS: 100,
  backgroundOrder: 'quadratic', unwrapAliasing: false, rrIntervalMs: 1000,
});

const contamIn = JSON.parse(fs.readFileSync(path.join(binsDir, 'contam.json'), 'utf8'));
const g2Contam = analyzePcFlow({
  rawPhase: new Float64Array(contamIn.ph), magnitude: new Float64Array(contamIn.mod),
  roiMask: new Uint16Array(contamIn.roi), isDynamicRoi: false,
  nx: contamIn.nx, ny: contamIn.ny, nt: contamIn.nt,
  pixelAreaMm2: 1.0, phaseEncoding: 'cm_s', vencCmS: 100,
  backgroundOrder: 'constant', unwrapAliasing: false, rrIntervalMs: 1000,
});

const stripIn = JSON.parse(fs.readFileSync(path.join(binsDir, 'strip.json'), 'utf8'));
const g2Strip = stripIn.cases.map((c) => {
  const r = analyzePcFlow({
    rawPhase: new Float64Array(c.ph), magnitude: new Float64Array(c.mod),
    roiMask: new Uint16Array(c.roi), isDynamicRoi: false,
    nx: c.nx, ny: c.ny, nt: c.nt, pixelAreaMm2: 1.0,
    phaseEncoding: 'cm_s', vencCmS: 100, backgroundOrder: 'quadratic',
    unwrapAliasing: false, rrIntervalMs: 1000,
  });
  return { name: c.name, background: r.background, warnings: r.warnings };
});

const g3Real = {};
const nPix = nx * ny;
for (const venc of [100, 45, 40, 35, 30]) {
  const twoV = 2 * venc;
  const rew = new Float64Array(ph.length);
  for (let i = 0; i < ph.length; i++) {
    rew[i] = ((ph[i] + venc) % twoV + twoV) % twoV - venc;
  }
  const r = analyzePcFlow({
    rawPhase: rew, magnitude: mod, roiMask: roi, isDynamicRoi: true,
    nx, ny, nt, pixelAreaMm2, phaseEncoding: 'cm_s', vencCmS: venc,
    backgroundOrder: 'none', unwrapAliasing: true, rrIntervalMs: 1000,
  });
  let maxRoiErr = 0;
  for (let t = 0; t < nt; t++) {
    const base = t * nPix;
    for (let i = 0; i < nPix; i++) {
      if (roi[base + i] > 0) {
        const err = Math.abs(r.maps.correctedVelocity[base + i] - ph[base + i]);
        if (err > maxRoiErr) maxRoiErr = err;
      }
    }
  }
  g3Real[String(venc)] = {
    meanFlowMlMin: r.vessels[0].meanFlowMlMin,
    maxRoiErr,
    unwrap: r.unwrap,
    loopFailedPixelsInRoi: r.vessels[0].loopFailedPixelsInRoi,
  };
}

const synIn = JSON.parse(fs.readFileSync(path.join(binsDir, 'syn.json'), 'utf8'));
const g3Syn = synIn.cases.map((c) => {
  const trueV = new Float64Array(c.trueV);
  const r = analyzePcFlow({
    rawPhase: new Float64Array(c.rew), magnitude: new Float64Array(c.mod),
    roiMask: new Uint16Array(c.roi), isDynamicRoi: false,
    nx: c.nx, ny: c.ny, nt: c.nt, pixelAreaMm2: 1.0,
    phaseEncoding: 'cm_s', vencCmS: c.venc, backgroundOrder: 'none',
    unwrapAliasing: true, rrIntervalMs: 1000,
  });
  let maxErr = 0;
  for (let i = 0; i < trueV.length; i++) {
    const e = Math.abs(r.maps.correctedVelocity[i] - trueV[i]);
    if (e > maxErr) maxErr = e;
  }
  return { name: c.name, maxErr, unwrap: r.unwrap, meanFlowMlMin: r.vessels[0].meanFlowMlMin };
});

const g4Auto = analyzePcFlow({
  rawPhase: ph, magnitude: mod, roiMask: null, isDynamicRoi: false,
  nx, ny, nt, pixelAreaMm2, phaseEncoding: 'cm_s', vencCmS: 100,
  backgroundOrder: 'linear', unwrapAliasing: true, rrIntervalMs: 1000,
  vesselThresholdPct: 15, minVesselAreaMm2: 4,
});
fs.writeFileSync(path.join(binsDir, 'auto_mask.u16'), Buffer.from(g4Auto.maps.lumenMaskMap.buffer, g4Auto.maps.lumenMaskMap.byteOffset, g4Auto.maps.lumenMaskMap.byteLength));

const vx0 = Math.hypot(affine[0][0], affine[1][0], affine[2][0]);
const vx1 = Math.hypot(affine[0][1], affine[1][1], affine[2][1]);
const cfRes = detectCarotids(
  { amplitude: mod, phase: ph, nx, ny, phases: nt, affine, voxelSize: [vx0, vx1] },
  { venc: 100 }
);

fs.writeFileSync(path.join(binsDir, 'js_results.json'), JSON.stringify({
  g1: { vessel: g1.vessels[0] },
  g2Real,
  g2Quad: { background: g2Quad.background, vessel: g2Quad.vessels[0] },
  g2Contam: { background: g2Contam.background, vessel: g2Contam.vessels[0] },
  g2Strip,
  g3Real,
  g3Syn,
  g4Auto: {
    background: g4Auto.background,
    unwrap: g4Auto.unwrap,
    detection: g4Auto.detection,
    vessels: g4Auto.vessels,
  },
  carotidFlow: {
    leftMeanFlow: cfRes.left.mean,
    rightMeanFlow: cfRes.right.mean,
    leftCurve: Array.from(cfRes.left.curve),
    rightCurve: Array.from(cfRes.right.curve),
  },
}));
"""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def docker_run(work_dir: Path, pydeps_dir: Path, cmd: list[str]) -> None:
    uid_gid = f"{os.getuid()}:{os.getgid()}"
    full_cmd = [
        "docker", "run", "--rm", "-i",
        "--user", uid_gid,
        "-e", "HOME=/work",
        "-e", "PYTHONPATH=/pydeps",
        "-v", f"{work_dir}:/work",
        "-v", f"{pydeps_dir}:/pydeps",
        PYTHON_IMAGE,
        *cmd,
    ]
    subprocess.run(full_cmd, check=True)


def ensure_pydeps(work_dir: Path, pydeps_dir: Path) -> None:
    pydeps_dir.mkdir(parents=True, exist_ok=True)
    if (pydeps_dir / "scipy").exists() and (pydeps_dir / "nibabel").exists():
        return
    docker_run(
        work_dir,
        pydeps_dir,
        ["python3", "-m", "pip", "install", "--no-cache-dir", "--quiet", "--target", "/pydeps",
         "numpy==2.2.4", "scipy==1.15.2", "nibabel==5.3.2"],
    )


def ensure_inputs(work_dir: Path) -> None:
    work_dir.mkdir(parents=True, exist_ok=True)
    for name, spec in PINNED_FILES.items():
        dst = work_dir / name
        if not dst.exists():
            urllib.request.urlretrieve(spec["url"], dst)
        actual = sha256_file(dst)
        if actual != spec["sha256"]:
            raise RuntimeError(f"SHA-256 mismatch for {name}: expected {spec['sha256']}, got {actual}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument("--work-dir", type=Path, required=True)
    parser.add_argument("--pydeps", type=Path, default=None)
    parser.add_argument("--emit-fixture", type=Path, default=None)
    args = parser.parse_args()

    work_dir = args.work_dir.resolve()
    pydeps_dir = (args.pydeps or (work_dir / "pydeps")).resolve()
    ensure_inputs(work_dir)
    ensure_pydeps(work_dir, pydeps_dir)

    (work_dir / "prep.py").write_text(INNER_PREP_SCRIPT, encoding="utf-8")
    (work_dir / "verify.py").write_text(INNER_VERIFY_SCRIPT, encoding="utf-8")

    # 1. Decode pinned NIfTIs & build synthetic cases inside pinned Python container
    docker_run(work_dir, pydeps_dir, ["python3", "/work/prep.py"])

    # 2. Run @neurodesk/pc-flow & @neurodesk/carotid-flow in Node
    subprocess.run(
        ["node", "--input-type=module", "-e", NODE_RUNNER, str(work_dir / "bins")],
        cwd=str(args.repo_root),
        check=True,
    )

    # 3. Verify all 4 gates against independent Python/NumPy/SciPy & upstream CSV inside container
    docker_run(work_dir, pydeps_dir, ["python3", "/work/verify.py"])

    report = json.loads((work_dir / "bins" / "report.json").read_text(encoding="utf-8"))
    fixture = {
        "schema": "pc-flow-oracle-reference-v1",
        "pythonImage": PYTHON_IMAGE,
        "hfCommit": HF_COMMIT,
        "upstreamCommit": UPSTREAM_COMMIT,
        "upstreamCsvSha256": PINNED_FILES["PCMTest_ph_Flow_data.csv"]["sha256"],
        **report,
    }
    if args.emit_fixture:
        args.emit_fixture.parent.mkdir(parents=True, exist_ok=True)
        args.emit_fixture.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote fixture: {args.emit_fixture}")


if __name__ == "__main__":
    main()
