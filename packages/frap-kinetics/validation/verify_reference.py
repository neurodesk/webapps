#!/usr/bin/env python3
"""
Four-gate independent Python/SciPy container oracle verifier for @neurodesk/frap-kinetics.

Runs an independent Python/NumPy/SciPy/tifffile implementation inside the pinned container
python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 (--network none)
and compares against Host Node execution of packages/frap-kinetics.
"""
import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
import zipfile

PINNED_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
FIXTURE_PATH = os.path.join(
    REPO_ROOT, "packages", "frap-kinetics", "test", "fixtures", "frap-kinetics-oracle-reference.json"
)

PYTHON_ORACLE_CODE = r"""
import json, math, os, sys
import xml.etree.ElementTree as ET
import numpy as np
import tifffile
from scipy.optimize import least_squares, brentq
from scipy.special import i0e, i1e

Z_HALF = float(brentq(lambda z: float(i0e(z) + i1e(z)) - 0.5, 0.1, 10.0, xtol=1e-15, rtol=1e-15))
T_HALF_OVER_TAU_D = 2.0 / Z_HALF
D_COEFF = 1.0 / (2.0 * Z_HALF)

def otsu_256(img):
    flat = img.ravel().astype(np.float64)
    lo, hi = float(flat.min()), float(flat.max())
    if hi <= lo:
        return lo
    hist, edges = np.histogram(flat, bins=256, range=(lo, hi))
    centers = 0.5 * (edges[:-1] + edges[1:])
    w1 = np.cumsum(hist).astype(np.float64)
    w2 = w1[-1] - w1
    tot = float(np.sum(hist * centers))
    s1 = np.cumsum(hist * centers)
    m1 = s1 / np.maximum(w1, 1e-12)
    m2 = (tot - s1) / np.maximum(w2, 1e-12)
    var = w1[:-1] * w2[:-1] * (m1[:-1] - m2[:-1]) ** 2
    return float(centers[int(np.argmax(var))])

def erode_3x3(mask, iterations=4):
    H, W = mask.shape
    cur = mask.astype(bool).copy()
    for _ in range(iterations):
        p = np.pad(cur, 1, mode="constant", constant_values=False)
        cur = (
            p[0:H, 0:W] & p[0:H, 1:W+1] & p[0:H, 2:W+2] &
            p[1:H+1, 0:W] & p[1:H+1, 1:W+1] & p[1:H+1, 2:W+2] &
            p[2:H+2, 0:W] & p[2:H+2, 1:W+1] & p[2:H+2, 2:W+2]
        )
    return cur

def soumpasis_phi(t, tau_d):
    out = np.zeros_like(t, dtype=np.float64)
    pos = t > 0
    z = 2.0 * tau_d / t[pos]
    out[pos] = i0e(z) + i1e(z)
    return out

def aicc(n, sse, p):
    k = p + 1
    if n <= k + 1:
        return None
    return float(n * math.log(max(sse / n, 1e-300)) + 2 * k + (2 * k * (k + 1)) / (n - k - 1))

def is_at_bound(val, lo, hi):
    return val <= lo + max(1e-6, 1e-4 * abs(lo)) or val >= hi - max(1e-6, 1e-4 * abs(hi))

def fit_models_py(t_post, y_post, w_um=None, geom_valid=False):
    t = np.asarray(t_post, dtype=np.float64)
    y = np.asarray(y_post, dtype=np.float64)
    n = len(t)
    Tobs = float(t[-1] - t[0])
    dt_min = float(np.min(np.diff(t)))
    k_min, k_max = 1e-4 / Tobs, 50.0 / dt_min
    tau_min, tau_max = 1e-3 * dt_min, 1e3 * Tobs
    y_lo, y_hi = -0.5, 1.25
    a_lo, a_hi = 0.0, 2.0
    sst = float(np.sum((y - y.mean()) ** 2))
    aicc_null = aicc(n, sst, 1)

    # 1-exp multi-start TRF
    best1 = None
    for k0 in np.geomspace(k_min * 2, k_max * 0.5, 10):
        r = least_squares(
            lambda p: p[0] + p[1] * (1.0 - np.exp(-p[2] * t)) - y,
            x0=[np.clip(y[0], y_lo, y_hi), np.clip(max(0.05, y[-5:].mean() - y[0]), a_lo, a_hi), k0],
            bounds=([y_lo, a_lo, k_min], [y_hi, a_hi, k_max]),
            method="trf", ftol=1e-13, xtol=1e-13, gtol=1e-13, max_nfev=10000,
        )
        if best1 is None or np.sum(r.fun ** 2) < np.sum(best1.fun ** 2):
            best1 = r
    y0_1, A_1, k_1 = [float(v) for v in best1.x]
    sse1 = float(np.sum(best1.fun ** 2))
    t_half1 = math.log(2.0) / k_1
    aicc1 = aicc(n, sse1, 3)
    b1 = is_at_bound(y0_1, y_lo, y_hi) or is_at_bound(A_1, a_lo, a_hi) or is_at_bound(k_1, k_min, k_max)
    id1 = (not b1) and (t_half1 <= 2 * Tobs) and ((aicc_null - aicc1) >= 2.0)

    # 2-exp multi-start TRF
    best2 = None
    for k1_0, k2_0 in [
        (10.0 / Tobs, 0.5 / Tobs),
        (50.0 / Tobs, 2.0 / Tobs),
        (2.0 / Tobs, 0.1 / Tobs),
        (4.0 * k_1, 0.25 * k_1),
    ]:
        r = least_squares(
            lambda p: p[0] + p[1] * (1.0 - np.exp(-p[2] * t)) + p[3] * (1.0 - np.exp(-p[4] * t)) - y,
            x0=[
                np.clip(y[0], y_lo, y_hi),
                np.clip(max(0.02, 0.4 * (y[-5:].mean() - y[0])), a_lo, a_hi),
                np.clip(k1_0, k_min * 1.5, k_max * 0.8),
                np.clip(max(0.02, 0.6 * (y[-5:].mean() - y[0])), a_lo, a_hi),
                np.clip(k2_0, k_min * 1.5, k_max * 0.8),
            ],
            bounds=([y_lo, a_lo, k_min, a_lo, k_min], [y_hi, a_hi, k_max, a_hi, k_max]),
            method="trf", ftol=1e-13, xtol=1e-13, gtol=1e-13, max_nfev=20000,
        )
        if best2 is None or np.sum(r.fun ** 2) < np.sum(best2.fun ** 2):
            best2 = r
    y0_2, A1, k1, A2, k2 = [float(v) for v in best2.x]
    if k2 > k1:
        A1, A2 = A2, A1
        k1, k2 = k2, k1
    sse2 = float(np.sum(best2.fun ** 2))
    Atot = A1 + A2
    t_half2 = float(brentq(lambda s: A1 * (1 - math.exp(-k1 * s)) + A2 * (1 - math.exp(-k2 * s)) - 0.5 * Atot, 0.0, max(100.0 / max(k2, 1e-9), Tobs * 100))) if Atot > 1e-12 else None
    aicc2 = aicc(n, sse2, 5)
    b2 = (
        is_at_bound(y0_2, y_lo, y_hi)
        or is_at_bound(A1, a_lo, a_hi)
        or is_at_bound(k1, k_min, k_max)
        or is_at_bound(A2, a_lo, a_hi)
        or is_at_bound(k2, k_min, k_max)
    )
    id2 = (
        (not b2)
        and ((math.log(2.0) / k2) <= 2 * Tobs)
        and (Atot > 1e-9 and min(A1, A2) / Atot >= 0.03)
        and (k1 / k2 >= 1.5)
        and ((aicc_null - aicc2) >= 2.0)
    )

    # Soumpasis multi-start TRF
    bestS = None
    for tau0 in np.geomspace(tau_min * 2, tau_max * 0.5, 10):
        r = least_squares(
            lambda p: p[0] + p[1] * soumpasis_phi(t, p[2]) - y,
            x0=[np.clip(y[0], y_lo, y_hi), np.clip(max(0.05, y[-5:].mean() - y[0]), a_lo, a_hi), tau0],
            bounds=([y_lo, a_lo, tau_min], [y_hi, a_hi, tau_max]),
            method="trf", ftol=1e-13, xtol=1e-13, gtol=1e-13, max_nfev=10000,
        )
        if bestS is None or np.sum(r.fun ** 2) < np.sum(bestS.fun ** 2):
            bestS = r
    y0_S, A_S, tauD = [float(v) for v in bestS.x]
    sseS = float(np.sum(bestS.fun ** 2))
    t_halfS = T_HALF_OVER_TAU_D * tauD
    aiccS = aicc(n, sseS, 3)
    bS = is_at_bound(y0_S, y_lo, y_hi) or is_at_bound(A_S, a_lo, a_hi) or is_at_bound(tauD, tau_min, tau_max)
    idS = (not bS) and (t_halfS <= 2 * Tobs) and ((aicc_null - aiccS) >= 2.0)
    D_S = (w_um ** 2) / (4.0 * tauD) if (geom_valid and w_um and w_um > 0) else None

    models = {
        "single_exp": dict(y0=y0_1, A=A_1, k=k_1, halfTimeSec=t_half1, mobileFraction=A_1/(1-y0_1), r2=1-sse1/sst, aicc=aicc1, identifiable=id1),
        "double_exp": dict(y0=y0_2, A1=A1, k1=k1, A2=A2, k2=k2, halfTimeSec=t_half2, fastHalfTimeSec=math.log(2)/k1, slowHalfTimeSec=math.log(2)/k2, mobileFraction=Atot/(1-y0_2), r2=1-sse2/sst, aicc=aicc2, identifiable=id2),
        "soumpasis": dict(y0=y0_S, A=A_S, tauD=tauD, halfTimeSec=t_halfS, mobileFraction=A_S/(1-y0_S), diffusionUm2PerSec=D_S, r2=1-sseS/sst, aicc=aiccS, identifiable=idS),
    }
    pool = [(m["aicc"], k) for k, m in models.items() if m["identifiable"]]
    selected = min(pool)[1] if pool else "none"
    return dict(selectedModel=selected, models=models)

def norm_py(t, ib, ir, ibg, bidx, mode):
    b_corr = ib - ibg
    r_corr = ir - ibg if ir is not None else None
    b_pre = float(b_corr[:bidx].mean())
    r_pre = float(r_corr[:bidx].mean()) if r_corr is not None else None
    if mode == "single" or r_corr is None:
        base = b_corr / b_pre
    else:
        base = (b_corr / b_pre) * (r_pre / r_corr)
    if mode == "fullscale":
        norm = (base - base[bidx]) / (1.0 - base[bidx])
    else:
        norm = base
    return norm, base, float(1.0 - base[bidx]), (float(r_corr[bidx] / r_pre) if r_corr is not None else None)

def main():
    work = sys.argv[1]
    out_json = sys.argv[2]

    # Gate 1: Bessel reference grid
    z_grid = np.geomspace(1e-8, 1e8, 200)
    bessel_ref = {
        "z": [float(v) for v in z_grid],
        "i0e": [float(v) for v in i0e(z_grid)],
        "i1e": [float(v) for v in i1e(z_grid)],
        "z_half": Z_HALF,
        "t_half_over_tau_d": T_HALF_OVER_TAU_D,
        "d_coeff": D_COEFF,
    }

    # Gate 2A: Example 1 OME-TIFF
    ome_path = os.path.join(work, "hf_upload", "live_cell_circle_frap.ome.tif")
    with tifffile.TiffFile(ome_path) as tf:
        stk = tf.asarray().astype(np.float64)
        root = ET.fromstring(tf.ome_metadata)
        ns = {"ome": "http://www.openmicroscopy.org/Schemas/OME/2016-06"}
        planes = sorted(root.findall(".//ome:Plane", ns), key=lambda p: int(p.attrib["TheT"]))
        t1 = np.array([float(p.attrib["DeltaT"]) for p in planes])
        px_um = float(root.find(".//ome:Pixels", ns).attrib["PhysicalSizeX"])
    T, H, W = stk.shape
    Y, X = np.ogrid[:H, :W]
    bx, by, br = 126.9710651111908, 110.75423601850312, 11.657731340949892
    bmask = (X - bx) ** 2 + (Y - by) ** 2 <= br ** 2
    bidx1 = 5
    pre1 = stk[:bidx1].mean(axis=0)
    thr1 = otsu_256(pre1)
    cell1 = pre1 > thr1
    bg1 = erode_3x3(~cell1, 4)
    ib1 = stk[:, bmask].mean(axis=1)
    ir1 = stk[:, cell1].mean(axis=1)
    ibg1 = stk[:, bg1].mean(axis=1)
    w_um1 = br * px_um
    delay1 = 0.2345

    ex1 = {"otsuThreshold": thr1, "bleachPixels": int(bmask.sum()), "referencePixels": int(cell1.sum()), "backgroundPixels": int(bg1.sum()), "bleachRadiusUm": w_um1, "modes": {}}
    for mode in ["double", "fullscale", "single"]:
        yn, base, depth, gap = norm_py(t1, ib1, ir1, ibg1, bidx1, mode)
        t_post = t1[bidx1:] - t1[bidx1] + delay1
        fit = fit_models_py(t_post, yn[bidx1:], w_um=w_um1, geom_valid=True)
        ex1["modes"][mode] = {
            "bleachDepth": depth,
            "gapRatioInstantaneous": gap if mode != "single" else None,
            "norm": [float(v) for v in yn],
            **fit,
        }

    # Gate 2B: Example 2 CSV
    csv_path = os.path.join(work, "hf_upload", "chromatin_grh_wt_frap.csv")
    M2 = np.loadtxt(csv_path, delimiter=",", skiprows=1)
    t2, ib2, ir2, ibg2 = M2[:, 0], M2[:, 1], M2[:, 2], M2[:, 3]
    bidx2 = 10
    ex2 = {"bleachFrame": bidx2, "rows": int(len(t2)), "modes": {}}
    for mode in ["double", "fullscale", "single"]:
        yn, base, depth, gap = norm_py(t2, ib2, ir2, ibg2, bidx2, mode)
        t_post = t2[bidx2:] - t2[bidx2]
        fit = fit_models_py(t_post, yn[bidx2:], w_um=None, geom_valid=False)
        ex2["modes"][mode] = {
            "bleachDepth": depth,
            "gapRatioInstantaneous": gap if mode != "single" else None,
            "norm": [float(v) for v in yn],
            **fit,
        }

    # Gate 1B: Histone-Halo real immobile control (19225325_histonehalo002.csv)
    hist_path = os.path.join(work, "19225325_histonehalo002.csv")
    hist_ref = None
    if os.path.exists(hist_path):
        raw_h = open(hist_path, "rb").read().decode("utf-16")
        rows_h = [[float(x) for x in l.strip().split("\t")[:4]] for l in raw_h.splitlines()[1:] if l.strip()]
        Mh = np.array(rows_h)
        th, ibh, irh, ibgh = Mh[:, 0], Mh[:, 1], Mh[:, 2], Mh[:, 3]
        bidxh = 10
        ynh, _, _, _ = norm_py(th, ibh, irh, ibgh, bidxh, "double")
        hist_ref = fit_models_py(th[bidxh:] - th[bidxh], ynh[bidxh:], w_um=None, geom_valid=False)

    with open(out_json, "w", encoding="utf-8") as f:
        json.dump({"bessel": bessel_ref, "example1": ex1, "example2": ex2, "histone": hist_ref}, f, indent=2)

if __name__ == "__main__":
    main()
"""

NODE_RUNNER_CODE = r"""
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = process.argv[2];
const workDir = process.argv[3];
const pyJsonPath = process.argv[4];
const outJsonPath = process.argv[5];

const {
  SOUMPASIS_D_COEFF,
  SOUMPASIS_T_HALF_OVER_TAU_D,
  SOUMPASIS_Z_HALF,
  analyzeFrapCurve,
  analyzeFrapMovie,
  analyzeFrapTable,
  besselI0e,
  besselI1e,
  soumpasisDPhiDTauD,
  soumpasisPhi,
} = await import(pathToFileURL(path.join(repoRoot, "packages/frap-kinetics/src/index.js")).href);
const { parseOmeDescription, readTiffDescription, readTiffStack } = await import(
  pathToFileURL(path.join(repoRoot, "packages/components/src/file-io/tiff.js")).href
);
const pyRef = JSON.parse(fs.readFileSync(pyJsonPath, "utf8"));

function parseOmePlaneTimes(xml, nFrames) {
  const planes = [];
  const re = /<Plane\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const attrs = m[1];
    const tIdx = attrs.match(/\bTheT="(\d+)"/);
    const dt = attrs.match(/\bDeltaT="([^"]+)"/);
    if (tIdx && dt) planes.push({ idx: Number(tIdx[1]), t: Number(dt[1]) });
  }
  planes.sort((a, b) => a.idx - b.idx);
  if (planes.length === nFrames) return Float64Array.from(planes.map((p) => p.t));
  return null;
}

// Gate 1: Bessel + derivative + synthetic + Histone + flat null
let maxErrI0e = 0;
let maxErrI1e = 0;
for (let i = 0; i < pyRef.bessel.z.length; i++) {
  const z = pyRef.bessel.z[i];
  maxErrI0e = Math.max(maxErrI0e, Math.abs(besselI0e(z) - pyRef.bessel.i0e[i]));
  maxErrI1e = Math.max(maxErrI1e, Math.abs(besselI1e(z) - pyRef.bessel.i1e[i]));
}
let maxDerivErr = 0;
for (const tau of [0.1, 0.5, 2.0, 10.0, 50.0]) {
  for (const tauD of [0.2, 1.5, 8.0]) {
    const eps = tauD * 1e-6;
    const fd = (soumpasisPhi(tau, tauD + eps) - soumpasisPhi(tau, tauD - eps)) / (2 * eps);
    const an = soumpasisDPhiDTauD(tau, tauD);
    maxDerivErr = Math.max(maxDerivErr, Math.abs(fd - an));
  }
}

// Synthetic recovery tests
const tSyn = Float64Array.from({ length: 120 }, (_, i) => i * 0.5);
const mkCurve = (fn) => {
  const b = new Float64Array(120);
  for (let i = 0; i < 10; i++) b[i] = 1000;
  for (let i = 10; i < 120; i++) b[i] = 1000 * fn(tSyn[i] - tSyn[10]);
  return b;
};
const syn1 = analyzeFrapCurve({ timeSec: tSyn, bleach: mkCurve((t) => 0.25 + 0.65 * (1 - Math.exp(-0.18 * t))) }, { normalization: "single" });
const syn2 = analyzeFrapCurve(
  { timeSec: tSyn, bleach: mkCurve((t) => 0.2 + 0.35 * (1 - Math.exp(-0.5 * t)) + 0.4 * (1 - Math.exp(-0.04 * t))) },
  { normalization: "single" },
);
const synS = analyzeFrapCurve(
  { timeSec: tSyn, bleach: mkCurve((t) => 0.2 + 0.7 * soumpasisPhi(t, 4.0)) },
  { normalization: "single", bleachRadiusUm: 2.0, geometryConfirmed: true },
);
// Flat constant post-bleach (truly immobile, zero recovery) -> selectedModel === "none"
const synFlat = analyzeFrapCurve(
  { timeSec: tSyn, bleach: mkCurve(() => 0.35) },
  { normalization: "single" },
);

let histoneNode = null;
const histPath = path.join(workDir, "19225325_histonehalo002.csv");
if (fs.existsSync(histPath)) {
  const rH = analyzeFrapTable(fs.readFileSync(histPath), { normalization: "double" });
  histoneNode = {
    selectedModel: rH.selectedModel,
    models: {
      single_exp: { identifiable: rH.models.single_exp.identifiable, halfTimeSec: rH.models.single_exp.halfTimeSec, mobileFraction: rH.models.single_exp.mobileFraction, r2: rH.models.single_exp.r2, aicc: rH.models.single_exp.aicc },
      double_exp: { identifiable: rH.models.double_exp.identifiable, boundHit: rH.models.double_exp.boundHit, notes: rH.models.double_exp.identifiabilityNotes },
      soumpasis: { identifiable: rH.models.soumpasis.identifiable, halfTimeSec: rH.models.soumpasis.halfTimeSec, notes: rH.models.soumpasis.identifiabilityNotes },
    },
  };
}

// Gate 2A: Example 1 OME-TIFF via real shared readTiffStack
const omeBuf = fs.readFileSync(path.join(workDir, "hf_upload", "live_cell_circle_frap.ome.tif"));
const omeAb = omeBuf.buffer.slice(omeBuf.byteOffset, omeBuf.byteOffset + omeBuf.byteLength);
const omeDesc = await readTiffDescription(omeAb);
const omeMeta = parseOmeDescription(omeDesc);
const stack = await readTiffStack(omeAb);
const omeTimes = parseOmePlaneTimes(omeDesc, stack.pages);
const movieInput = {
  data: stack.data,
  width: stack.width,
  height: stack.height,
  frames: stack.pages,
  timeSec: omeTimes,
  pixelSizeUm: omeMeta.pixelSize.x,
};
const ex1Node = { modes: {} };
for (const mode of ["double", "fullscale", "single"]) {
  const res = analyzeFrapMovie(movieInput, {
    roiMode: "circle",
    bleachX: 126.9710651111908,
    bleachY: 110.75423601850312,
    bleachRadiusPx: 11.657731340949892,
    referenceMode: mode === "single" ? "whole_cell" : "whole_cell",
    backgroundMode: "auto",
    bleachDelaySec: 0.2345,
    normalization: mode,
  });
  ex1Node.roiSummary = res.roiSummary;
  ex1Node.modes[mode] = {
    selectedModel: res.selectedModel,
    bleachDepth: res.qc.bleachDepth,
    gapRatioInstantaneous: res.qc.gapRatioInstantaneous,
    gapRatio10: res.qc.gapRatio10,
    norm: res.curves.normalized,
    models: Object.fromEntries(
      ["single_exp", "double_exp", "soumpasis"].map((k) => {
        const m = res.models[k];
        return [k, { ...m.params, halfTimeSec: m.halfTimeSec, fastHalfTimeSec: m.fastHalfTimeSec ?? null, slowHalfTimeSec: m.slowHalfTimeSec ?? null, mobileFraction: m.mobileFraction, diffusionUm2PerSec: m.diffusionUm2PerSec, r2: m.r2, aicc: m.aicc, identifiable: m.identifiable, lag1Autocorr: m.lag1Autocorr }];
      }),
    ),
  };
}

// Auto ROI mode must suppress physical D
const ex1Auto = analyzeFrapMovie(movieInput, { roiMode: "auto", referenceMode: "whole_cell", backgroundMode: "auto", normalization: "double", bleachDelaySec: 0.2345 });
// Rigid drift mode smoke check
const ex1Rigid = analyzeFrapMovie(movieInput, { roiMode: "circle", bleachX: 126.9710651111908, bleachY: 110.75423601850312, bleachRadiusPx: 11.657731340949892, referenceMode: "whole_cell", backgroundMode: "auto", driftCorrection: "rigid", normalization: "double", bleachDelaySec: 0.2345 });

// Gate 2B: Example 2 CSV
const csvBytes = fs.readFileSync(path.join(workDir, "hf_upload", "chromatin_grh_wt_frap.csv"));
const ex2Node = { modes: {} };
for (const mode of ["double", "fullscale", "single"]) {
  const res = analyzeFrapTable(csvBytes, { normalization: mode });
  ex2Node.modes[mode] = {
    selectedModel: res.selectedModel,
    bleachFrame: res.bleachFrame,
    bleachDepth: res.qc.bleachDepth,
    acquisitionPhotobleaching: res.qc.acquisitionPhotobleaching,
    norm: res.curves.normalized,
    models: Object.fromEntries(
      ["single_exp", "double_exp", "soumpasis"].map((k) => {
        const m = res.models[k];
        return [k, { ...m.params, halfTimeSec: m.halfTimeSec, fastHalfTimeSec: m.fastHalfTimeSec ?? null, slowHalfTimeSec: m.slowHalfTimeSec ?? null, mobileFraction: m.mobileFraction, diffusionUm2PerSec: m.diffusionUm2PerSec, r2: m.r2, aicc: m.aicc, identifiable: m.identifiable, lag1Autocorr: m.lag1Autocorr }];
      }),
    ),
  };
}

// Gate 3: Raw UTF-16 LE BOM vs UTF-8 CSV equivalence + ms/min time scaling
const utf16Res = analyzeFrapTable(fs.readFileSync(path.join(workDir, "19225325_grh_wt_001.csv")), { normalization: "double" });
const csvStr = csvBytes.toString("utf8").trim().split("\n");
const msCsv = ["time [ms],bleach,reference,background", ...csvStr.slice(1).map((l) => { const p = l.split(","); p[0] = String(Number(p[0]) * 1000); return p.join(","); })].join("\n");
const msRes = analyzeFrapTable(msCsv, { normalization: "double" });

const report = {
  gate1: {
    maxErrI0e,
    maxErrI1e,
    maxDerivErr,
    zHalfErr: Math.abs(SOUMPASIS_Z_HALF - pyRef.bessel.z_half),
    tHalfRatioErr: Math.abs(SOUMPASIS_T_HALF_OVER_TAU_D - pyRef.bessel.t_half_over_tau_d),
    dCoeffErr: Math.abs(SOUMPASIS_D_COEFF - pyRef.bessel.d_coeff),
    syn1: { selected: syn1.selectedModel, k: syn1.models.single_exp.params.k, mf: syn1.models.single_exp.mobileFraction },
    syn2: { selected: syn2.selectedModel, k1: syn2.models.double_exp.params.k1, k2: syn2.models.double_exp.params.k2, mf: syn2.models.double_exp.mobileFraction },
    synS: { selected: synS.selectedModel, tauD: synS.models.soumpasis.params.tauD, D: synS.models.soumpasis.diffusionUm2PerSec, mf: synS.models.soumpasis.mobileFraction },
    synFlatSelected: synFlat.selectedModel,
    histone: histoneNode,
  },
  gate2: {
    example1: ex1Node,
    example2: ex2Node,
  },
  gate3: {
    autoRoiDSuppressed: ex1Auto.models.soumpasis.diffusionUm2PerSec === null,
    rigidMaxDriftPx: ex1Rigid.roiSummary.maxDriftPx,
    rigidD: ex1Rigid.models.soumpasis.diffusionUm2PerSec,
    utf16MaxDiff: Math.max(...utf16Res.curves.normalized.map((v, i) => Math.abs(v - ex2Node.modes.double.norm[i]))),
    utf16HalfTimeDiff: Math.abs(utf16Res.models.double_exp.halfTimeSec - ex2Node.modes.double.models.double_exp.halfTimeSec),
    msTimeHalfTimeDiff: Math.abs(msRes.models.double_exp.halfTimeSec - ex2Node.modes.double.models.double_exp.halfTimeSec),
    ex1DoubleVsFullscaleTauDDiff: Math.abs(ex1Node.modes.double.models.soumpasis.tauD - ex1Node.modes.fullscale.models.soumpasis.tauD),
    ex2DoubleVsFullscaleHalfTimeDiff: Math.abs(ex2Node.modes.double.models.double_exp.halfTimeSec - ex2Node.modes.fullscale.models.double_exp.halfTimeSec),
  },
};
fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2));
"""


def assert_close(a, b, tol, label, rel=False):
    if a is None or b is None:
        if a is not b:
            raise AssertionError(f"{label}: expected {b}, got {a}")
        return 0.0
    diff = abs(a - b)
    denom = max(abs(b), 1e-12) if rel else 1.0
    if diff / denom > tol:
        raise AssertionError(f"{label}: diff={diff:.3e} (rel={diff/denom:.3e}) > tol={tol} (node={a}, py={b})")
    return diff


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--write-fixture", action="store_true")
    ap.add_argument("--hf-commit", default=None)
    args = ap.parse_args()

    work_dir = os.path.abspath(args.work_dir)
    py_script = os.path.join(work_dir, "_oracle_py.py")
    py_out = os.path.join(work_dir, "_oracle_py_out.json")
    node_script = os.path.join(work_dir, "_oracle_node.mjs")
    node_out = os.path.join(work_dir, "_oracle_node_out.json")

    with open(py_script, "w", encoding="utf-8") as f:
        f.write(PYTHON_ORACLE_CODE)
    with open(node_script, "w", encoding="utf-8") as f:
        f.write(NODE_RUNNER_CODE)

    try:
        # 1. Run independent Python/SciPy oracle offline inside pinned container
        subprocess.run(
            [
                "docker", "run", "--rm", "--network", "none",
                "--user", f"{os.getuid()}:{os.getgid()}",
                "-e", "PYTHONPATH=/work/pydeps",
                "-v", f"{work_dir}:/work",
                PINNED_IMAGE,
                "python3", "/work/_oracle_py.py", "/work", "/work/_oracle_py_out.json",
            ],
            check=True,
        )
        # 2. Run Host Node package
        subprocess.run(
            ["node", node_script, REPO_ROOT, work_dir, py_out, node_out],
            cwd=REPO_ROOT,
            check=True,
        )

        py_ref = json.load(open(py_out))
        nd = json.load(open(node_out))

        # --- Gate 1 checks ---
        g1 = nd["gate1"]
        assert g1["maxErrI0e"] < 1e-13, f"maxErrI0e={g1['maxErrI0e']}"
        assert g1["maxErrI1e"] < 1e-13, f"maxErrI1e={g1['maxErrI1e']}"
        assert g1["maxDerivErr"] < 1e-8, f"maxDerivErr={g1['maxDerivErr']}"
        assert g1["zHalfErr"] < 1e-14
        assert g1["tHalfRatioErr"] < 1e-14
        assert g1["dCoeffErr"] < 1e-14
        assert g1["syn1"]["selected"] == "single_exp"
        assert_close(g1["syn1"]["k"], 0.18, 1e-7, "syn1.k", rel=True)
        assert_close(g1["syn1"]["mf"], 0.65 / 0.75, 1e-7, "syn1.mf", rel=True)
        assert g1["syn2"]["selected"] == "double_exp"
        assert_close(g1["syn2"]["k1"], 0.5, 1e-7, "syn2.k1", rel=True)
        assert_close(g1["syn2"]["k2"], 0.04, 1e-7, "syn2.k2", rel=True)
        assert g1["synS"]["selected"] == "soumpasis"
        assert_close(g1["synS"]["tauD"], 4.0, 1e-7, "synS.tauD", rel=True)
        assert_close(g1["synS"]["D"], 0.25, 1e-7, "synS.D", rel=True)
        assert g1["synFlatSelected"] == "none", f"Expected flat curve -> none, got {g1['synFlatSelected']}"
        if g1["histone"] and py_ref["histone"]:
            assert g1["histone"]["selectedModel"] == "single_exp"
            assert g1["histone"]["models"]["single_exp"]["identifiable"] is True
            assert g1["histone"]["models"]["double_exp"]["identifiable"] is False
            assert g1["histone"]["models"]["soumpasis"]["identifiable"] is False
            assert_close(g1["histone"]["models"]["single_exp"]["halfTimeSec"], py_ref["histone"]["models"]["single_exp"]["halfTimeSec"], 1e-4, "histone.t_half", rel=True)
        print(f"GATE 1 PASS: maxErrI0e={g1['maxErrI0e']:.2e}, maxErrI1e={g1['maxErrI1e']:.2e}, maxDerivErr={g1['maxDerivErr']:.2e}, syn1/2/S exact, flat=none, histone=1exp(2exp/soump rejected)")

        # --- Gate 2 checks ---
        max_trace_err = 0.0
        max_param_rel_err = 0.0
        for ex_key in ["example1", "example2"]:
            py_ex = py_ref[ex_key]
            nd_ex = nd["gate2"][ex_key]
            for mode in ["double", "fullscale", "single"]:
                pm = py_ex["modes"][mode]
                nm = nd_ex["modes"][mode]
                assert nm["selectedModel"] == pm["selectedModel"], f"{ex_key}.{mode} selected mismatch: node={nm['selectedModel']} py={pm['selectedModel']}"
                for a, b in zip(nm["norm"], pm["norm"]):
                    max_trace_err = max(max_trace_err, abs(a - b))
                assert max_trace_err < 1e-10, f"{ex_key}.{mode} trace diff {max_trace_err}"
                for mname in ["single_exp", "double_exp", "soumpasis"]:
                    p_mod = pm["models"][mname]
                    n_mod = nm["models"][mname]
                    assert n_mod["identifiable"] == p_mod["identifiable"], f"{ex_key}.{mode}.{mname} identifiable mismatch"
                    for field in ["halfTimeSec", "mobileFraction", "r2", "aicc", "diffusionUm2PerSec"]:
                        if field in p_mod and p_mod[field] is not None:
                            d = assert_close(n_mod[field], p_mod[field], 1e-4, f"{ex_key}.{mode}.{mname}.{field}", rel=True)
                            max_param_rel_err = max(max_param_rel_err, d / max(abs(p_mod[field]), 1e-12))
        print(f"GATE 2 PASS: max_trace_err={max_trace_err:.2e}, max_param_rel_err={max_param_rel_err:.2e}, all 6 (example x norm) winners match SciPy TRF")

        # --- Gate 3 checks ---
        g3 = nd["gate3"]
        assert g3["autoRoiDSuppressed"] is True
        assert g3["utf16MaxDiff"] < 1e-12
        assert g3["utf16HalfTimeDiff"] < 1e-10
        assert g3["msTimeHalfTimeDiff"] < 1e-10
        assert g3["ex1DoubleVsFullscaleTauDDiff"] < 1e-6
        assert g3["ex2DoubleVsFullscaleHalfTimeDiff"] < 1e-5
        print(f"GATE 3 PASS: autoD_suppressed=True, utf16_diff={g3['utf16MaxDiff']:.2e}, ms_diff={g3['msTimeHalfTimeDiff']:.2e}, affine_diff={g3['ex1DoubleVsFullscaleTauDDiff']:.2e}")

        # Build compact summary fixture (without huge per-frame arrays)
        def compact_mode(m):
            return {
                "selectedModel": m["selectedModel"],
                "bleachDepth": round(m["bleachDepth"], 6),
                "models": {
                    k: {
                        f: (round(v[f], 6) if isinstance(v[f], float) else v[f])
                        for f in ["y0", "A", "k", "A1", "k1", "A2", "k2", "tauD", "halfTimeSec", "fastHalfTimeSec", "slowHalfTimeSec", "mobileFraction", "diffusionUm2PerSec", "r2", "aicc", "identifiable"]
                        if f in v
                    }
                    for k, v in m["models"].items()
                },
            }

        fixture = {
            "oracle": {
                "image": PINNED_IMAGE,
                "pythonPackages": {"numpy": "2.2.4", "scipy": "1.15.2", "tifffile": "2025.3.30", "czifile": "2019.7.2.1"},
                "hfDatasetCommit": args.hf_commit or (json.load(open(FIXTURE_PATH))["oracle"].get("hfDatasetCommit") if os.path.exists(FIXTURE_PATH) else None),
            },
            "gate1": {
                "maxErrI0e": g1["maxErrI0e"],
                "maxErrI1e": g1["maxErrI1e"],
                "maxDerivErr": g1["maxDerivErr"],
                "histoneSelected": g1["histone"]["selectedModel"] if g1["histone"] else None,
                "histoneSingleExpHalfTimeSec": round(g1["histone"]["models"]["single_exp"]["halfTimeSec"], 6) if g1["histone"] else None,
                "histoneSingleExpMf": round(g1["histone"]["models"]["single_exp"]["mobileFraction"], 6) if g1["histone"] else None,
            },
            "example1": {
                "otsuThreshold": round(py_ref["example1"]["otsuThreshold"], 8),
                "bleachPixels": py_ref["example1"]["bleachPixels"],
                "referencePixels": py_ref["example1"]["referencePixels"],
                "backgroundPixels": py_ref["example1"]["backgroundPixels"],
                "bleachRadiusUm": round(py_ref["example1"]["bleachRadiusUm"], 8),
                "modes": {mode: compact_mode(nd["gate2"]["example1"]["modes"][mode]) for mode in ["double", "fullscale", "single"]},
            },
            "example2": {
                "bleachFrame": py_ref["example2"]["bleachFrame"],
                "rows": py_ref["example2"]["rows"],
                "modes": {mode: compact_mode(nd["gate2"]["example2"]["modes"][mode]) for mode in ["double", "fullscale", "single"]},
            },
        }

        if args.write_fixture:
            os.makedirs(os.path.dirname(FIXTURE_PATH), exist_ok=True)
            with open(FIXTURE_PATH, "w", encoding="utf-8") as f:
                json.dump(fixture, f, indent=2)
                f.write("\n")
            print(f"Wrote fixture to {FIXTURE_PATH}")
        else:
            committed = json.load(open(FIXTURE_PATH))
            for ex_key in ["example1", "example2"]:
                for mode in ["double", "fullscale", "single"]:
                    cm = committed[ex_key]["modes"][mode]
                    lm = fixture[ex_key]["modes"][mode]
                    assert cm["selectedModel"] == lm["selectedModel"]
                    for mname in ["single_exp", "double_exp", "soumpasis"]:
                        for field in ["halfTimeSec", "mobileFraction", "r2", "aicc", "diffusionUm2PerSec"]:
                            if cm["models"][mname].get(field) is not None:
                                assert_close(lm["models"][mname][field], cm["models"][mname][field], 1e-5, f"fixture.{ex_key}.{mode}.{mname}.{field}", rel=True)
            print("GATE 4 PASS: committed offline fixture matches live container verification within tolerance")
    finally:
        for p in [py_script, py_out, node_script, node_out]:
            if os.path.exists(p):
                os.remove(p)


if __name__ == "__main__":
    main()
