#!/usr/bin/env python3
"""4-gate pinned-container reference oracle for @neurodesk/flim-phasor.

Runs Python/NumPy/PhasorPy inside the pinned container image (offline, host UID/GID)
and invokes the actual JS implementation in packages/flim-phasor via host Node.

Gates:
  Gate 1 — Continuous semicircle / normal lifetime / FRET trajectory (incl. E=1 limit),
           discrete geometric-series finite-bin exponential identity, and exact-Fourier
           shifted-IRF calibration recovery vs phasorpy==0.6 (<= 1e-12).
  Gate 2 — Real-data parity on BOTH prepared examples:
           (a) Zebrafish embryo TCSPC + Fluorescein IRF (raw h1/h2, calibrated h1/h2,
               exact NumPy NaN-aware nearest-edge median filter, tau_phi, tau_mod, tau_N,
               deltaTau, QC counts, Cursor 1/2 counts & medians) <= 1e-12.
           (b) Fixed CFP / CFP-YFP .ref (float64-promoted polar decode, phasor_filter_median
               exact 0.0 match, apparent/normal lifetimes, FRET trajectory & nearest-neighbor
               efficiency E map, Cursor 1/2 donor vs FRET separation) <= 1e-12 (plus float32
               phasorpy.io.phasor_from_simfcs_referenced parity <= 1e-6).
  Gate 3 — Format, invariance & edge guards:
           .r64 zlib-compressed round-trip (direct zlib bit-exact 0.0 + lfdfiles.simfcsr64_write <= 1e-6),
           photon scaling invariance, common circular bin-shift calibration invariance,
           zero-photon NaN, absent h2 rejection, mismatched reference bin rejection,
           uncalibrated TCSPC warning.
  Gate 4 — Committed offline fixture matches live container verification within tolerance.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
from pathlib import Path

PINNED_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE_PATH = REPO_ROOT / "packages/flim-phasor/test/fixtures/flim-phasor-oracle-reference.json"

CONTAINER_PY = r"""
import json, math, zlib
from pathlib import Path
import numpy as np
import tifffile
import phasorpy.phasor as pp
import phasorpy.io as pio
import lfdfiles

work = Path("/work")
hf = work / "hf_upload"

def exact_nanmedian_nearest(arr, size=3, repeat=2):
    out = np.asarray(arr, dtype=np.float64).copy()
    h, w = out.shape
    rad = size // 2
    for _ in range(repeat):
        nxt = np.full_like(out, np.nan)
        for y in range(h):
            for x in range(w):
                if not np.isfinite(out[y, x]):
                    continue
                vals = []
                for dy in range(-rad, rad + 1):
                    yy = 0 if y + dy < 0 else (h - 1 if y + dy >= h else y + dy)
                    for dx in range(-rad, rad + 1):
                        xx = 0 if x + dx < 0 else (w - 1 if x + dx >= w else x + dx)
                        v = out[yy, xx]
                        if np.isfinite(v):
                            vals.append(v)
                if vals:
                    nxt[y, x] = float(np.median(vals))
        out = nxt
    return out

def summarize(arr, mask):
    vals = arr[mask]
    vals = vals[np.isfinite(vals)]
    if vals.size == 0:
        return {"count": 0, "median": None, "q25": None, "q75": None, "iqr": None}
    q25, med, q75 = np.percentile(vals, [25.0, 50.0, 75.0])
    return {
        "count": int(vals.size),
        "median": float(med),
        "q25": float(q25),
        "q75": float(q75),
        "iqr": float(q75 - q25),
    }

# --- GATE 1: Continuous analytic, discrete geometric-series, and band-limited calibration ---
freq = 80.0
N = 64
T = 1000.0 / freq
k = np.arange(N, dtype=np.float64)

gate1 = {"continuous": {}, "discrete": {}, "bandlimited": {}, "fret": {}}

# 1a: Normal lifetime and FRET donor trajectories (h=1 and h=2, incl. E=1 limit)
norm_pts = [(0.72, 0.45), (0.5, 0.5), (0.70, 0.29), (0.42, 0.31), (0.20, 0.40)]
gate1["continuous"]["normalLifetime"] = [
    {"g": g, "s": s, "h1": float(pp.phasor_to_normal_lifetime(g, s, freq)),
     "h2": float(pp.phasor_to_normal_lifetime(g, s, freq * 2.0))}
    for g, s in norm_pts
]

eff_grid = np.linspace(0.0, 1.0, 101)
fret_cases = [
    {"id": "f1_bg0_h1", "h": 1, "tauD": 2.5, "f_fret": 1.0, "f_bg": 0.0, "bgG": 0.0, "bgS": 0.0},
    {"id": "f1_bg01_h1", "h": 1, "tauD": 1.2418470786, "f_fret": 1.0, "f_bg": 0.1, "bgG": 0.60, "bgS": 0.41},
    {"id": "f075_bg02_h1", "h": 1, "tauD": 2.5, "f_fret": 0.75, "f_bg": 0.2, "bgG": 0.50, "bgS": 0.30},
    {"id": "f1_bg01_h2", "h": 2, "tauD": 2.5, "f_fret": 1.0, "f_bg": 0.1, "bgG": 0.30, "bgS": 0.20},
]
for fc in fret_cases:
    fg, fs = pp.phasor_from_fret_donor(
        freq * fc["h"],
        fc["tauD"],
        fret_efficiency=eff_grid,
        donor_fretting=fc["f_fret"],
        donor_background=fc["f_bg"],
        background_real=fc["bgG"],
        background_imag=fc["bgS"],
    )
    gate1["fret"][fc["id"]] = {"g": fg.tolist(), "s": fs.tolist()}

# 1b: Discrete finite-bin exponential closed form z_h = (1-q)/(1 - q*exp(i*2*pi*h/N))
for tau in [0.5, 2.0, 4.0]:
    dt = T / N
    sig = np.exp(-k * dt / tau)
    m_d, g_d, s_d = pp.phasor_from_signal(sig, axis=0, harmonic=[1, 2])
    q = math.exp(-dt / tau)
    z1 = (1.0 - q) / (1.0 - q * complex(math.cos(2 * math.pi / N), math.sin(2 * math.pi / N)))
    z2 = (1.0 - q) / (1.0 - q * complex(math.cos(4 * math.pi / N), math.sin(4 * math.pi / N)))
    assert abs(g_d[0] - z1.real) < 1e-14 and abs(s_d[0] - z1.imag) < 1e-14
    assert abs(g_d[1] - z2.real) < 1e-14 and abs(s_d[1] - z2.imag) < 1e-14
    gate1["discrete"][f"tau_{tau}"] = {
        "h1": [float(g_d[0]), float(s_d[0])],
        "h2": [float(g_d[1]), float(s_d[1])],
    }

# 1c: Positive band-limited synthetic signal with exact Fourier coefficients & +13 bin IRF shift
# Signal y[k] = 1 + 0.5*2*(g1*cos(theta) + s1*sin(theta))? Wait: scaled by 0.5 guarantees y[k] > 0!
# Actually, let A = 100, and y[k] = A * (1 + 2*a1*cos(t - shift) + 2*b1*sin(t - shift))
# Wait: for phasor (g1, s1) on semicircle, m1 <= 1; multiplying by 0.45 gives positive y[k] with exact phasor 0.45*z_shifted,
# and IRF calibration against reference built with the SAME 0.45 modulation scaling & +13 bin shift cancels both shift AND 0.45 exactly!
shift_rad_1 = 2.0 * math.pi * 13 / N
shift_rad_2 = 4.0 * math.pi * 13 / N
def make_pos_bandlimited(tau, mod_scale=0.35):
    w1 = 2 * math.pi * freq * 1e-3
    w2 = 2 * math.pi * 2 * freq * 1e-3
    g1, s1 = 1.0 / (1.0 + (w1 * tau)**2), (w1 * tau) / (1.0 + (w1 * tau)**2)
    g2, s2 = 1.0 / (1.0 + (w2 * tau)**2), (w2 * tau) / (1.0 + (w2 * tau)**2)
    t1 = 2 * math.pi * k / N - shift_rad_1
    t2 = 4 * math.pi * k / N - shift_rad_2
    # Since cos(2*pi*k/N - phi) has DFT cosine coeff 0.5*cos(phi) and sine coeff 0.5*sin(phi):
    # To get exact phasor mod_scale*(g*cos(shift)-s*sin(shift), ...), use 2*mod_scale*(g*cos(t) + s*sin(t))
    y = 1.0 + 2.0 * mod_scale * (g1 * np.cos(t1) + s1 * np.sin(t1)) + 2.0 * (mod_scale * 0.4) * (g2 * np.cos(t2) + s2 * np.sin(t2))
    assert np.all(y > 0.0), f"Non-positive bandlimited signal for tau={tau}: min={y.min()}"
    return y * 1000.0

bl_ref = make_pos_bandlimited(4.0)
bl_samples = {str(tau): make_pos_bandlimited(tau).tolist() for tau in [0.5, 2.0, 4.0]}
gate1["bandlimited"] = {"ref": bl_ref.tolist(), "samples": bl_samples}

# --- GATE 2a: Example 1 (embryo_tcspc_256.tif + fluorescein_ref_64.tif) ---
embryo = tifffile.imread(str(hf / "embryo_tcspc_256.tif"))
fluor = tifffile.imread(str(hf / "fluorescein_ref_64.tif"))
I_e = embryo.sum(axis=0, dtype=np.float64)
m_e, g_e_raw, s_e_raw = pp.phasor_from_signal(embryo, axis=0, harmonic=[1, 2])
ref1d = fluor.sum(axis=(1, 2), dtype=np.float64)
m_r, g_r, s_r = pp.phasor_from_signal(ref1d, axis=0, harmonic=[1, 2])
g_e_cal, s_e_cal = pp.phasor_calibrate(
    g_e_raw, s_e_raw,
    np.array([m_r]), g_r[:, None], s_r[:, None],
    frequency=80.0, lifetime=4.0, harmonic=[1, 2]
)

g1_med = exact_nanmedian_nearest(g_e_cal[0], size=3, repeat=2)
s1_med = exact_nanmedian_nearest(s_e_cal[0], size=3, repeat=2)
mask_e = (I_e >= 100.0) & np.isfinite(g1_med) & np.isfinite(s1_med)

w1 = 2.0 * math.pi * 80.0 * 1e-3
tp_e = np.where((g1_med > 0) & (s1_med >= 0), s1_med / (g1_med * w1), np.nan)
m2_e = g1_med**2 + s1_med**2
tm_e = np.where((m2_e > 0) & (m2_e <= 1.0), np.sqrt(np.maximum(0.0, 1.0 / np.where(m2_e > 0, m2_e, 1.0) - 1.0)) / w1, np.nan)
tn_e = np.where(s1_med > 0, np.tan(0.5 * np.arctan2(s1_med, g1_med - 0.5)) / w1, np.nan)
dt_e = np.where(np.isfinite(tp_e) & np.isfinite(tm_e), tm_e - tp_e, np.nan)

# Compare against phasorpy's phasor_to_apparent_lifetime & phasor_to_normal_lifetime on physical interior pixels
tp_pp, tm_pp = pp.phasor_to_apparent_lifetime(g1_med, s1_med, frequency=80.0)
tn_pp = pp.phasor_to_normal_lifetime(g1_med, s1_med, frequency=80.0)
phys_e = mask_e & (g1_med > 0) & (s1_med > 0) & (m2_e < 1.0)
assert np.max(np.abs(tp_e[phys_e] - tp_pp[phys_e])) < 1e-14
assert np.max(np.abs(tm_e[phys_e] - tm_pp[phys_e])) < 1e-14
assert np.max(np.abs(tn_e[phys_e] - tn_pp[phys_e])) < 1e-14

c1_e = mask_e & (((g1_med - 0.68)**2 + (s1_med - 0.31)**2) <= 0.06**2)
c2_e = mask_e & (((g1_med - 0.78)**2 + (s1_med - 0.23)**2) <= 0.06**2)

# Save full arrays for pixel-by-pixel JS parity comparison
np.savez(
    work / "oracle_arrays.npz",
    e_raw_g1=g_e_raw[0], e_raw_s1=s_e_raw[0],
    e_raw_g2=g_e_raw[1], e_raw_s2=s_e_raw[1],
    e_cal_g1=g_e_cal[0], e_cal_s1=s_e_cal[0],
    e_cal_g2=g_e_cal[1], e_cal_s2=s_e_cal[1],
    e_med_g1=g1_med, e_med_s1=s1_med,
    e_valid_mask=mask_e.astype(np.uint8),
    e_tau_phi=tp_e, e_tau_mod=tm_e, e_tau_norm=tn_e,
)

# --- GATE 2b: Example 2 (cfp_and_cfp_yfp.ref) ---
raw_ref = np.fromfile(str(hf / "cfp_and_cfp_yfp.ref"), dtype="<f4").reshape(5, 256, 256)
I_c = raw_ref[0].astype(np.float64)
phi1_c = np.deg2rad(raw_ref[1].astype(np.float64))
mod1_c = raw_ref[2].astype(np.float64)
g1_c_raw = mod1_c * np.cos(phi1_c)
s1_c_raw = mod1_c * np.sin(phi1_c)

# Compare against phasorpy float32 reader
m_c_pp, g_c_pp, s_c_pp, _ = pio.phasor_from_simfcs_referenced(str(hf / "cfp_and_cfp_yfp.ref"), harmonic=[1, 2])
f32_max_dg = float(np.max(np.abs(g1_c_raw - g_c_pp[0])))
f32_max_ds = float(np.max(np.abs(s1_c_raw - s_c_pp[0])))

# Exact NaN-aware median (and verify bit-for-bit 0.0 match against phasorpy.phasor_filter_median on float64!)
_, g1_c_ppmed, s1_c_ppmed = pp.phasor_filter_median(I_c, g1_c_raw, s1_c_raw, size=3, repeat=2)
g1_c_med = exact_nanmedian_nearest(g1_c_raw, size=3, repeat=2)
s1_c_med = exact_nanmedian_nearest(s1_c_raw, size=3, repeat=2)
assert float(np.max(np.abs(g1_c_med - g1_c_ppmed))) == 0.0
assert float(np.max(np.abs(s1_c_med - s1_c_ppmed))) == 0.0

mask_c = (I_c >= 9000.0) & np.isfinite(g1_c_med) & np.isfinite(s1_c_med)
tp_c = np.where((g1_c_med > 0) & (s1_c_med >= 0), s1_c_med / (g1_c_med * w1), np.nan)
m2_c = g1_c_med**2 + s1_c_med**2
tm_c = np.where((m2_c > 0) & (m2_c <= 1.0), np.sqrt(np.maximum(0.0, 1.0 / np.where(m2_c > 0, m2_c, 1.0) - 1.0)) / w1, np.nan)
tn_c = np.where(s1_c_med > 0, np.tan(0.5 * np.arctan2(s1_c_med, g1_c_med - 0.5)) / w1, np.nan)
dt_c = np.where(np.isfinite(tp_c) & np.isfinite(tm_c), tm_c - tp_c, np.nan)

tau_d = float(pp.phasor_to_normal_lifetime(0.72, 0.45, 80.0))
fret_grid_1001 = np.linspace(0.0, 1.0, 1001)
fg_c, fs_c = pp.phasor_from_fret_donor(
    80.0, tau_d,
    fret_efficiency=fret_grid_1001,
    donor_fretting=1.0,
    donor_background=0.1,
    background_real=0.60,
    background_imag=0.41,
)
g1_c_masked = np.where(mask_c, g1_c_med, np.nan)
s1_c_masked = np.where(mask_c, s1_c_med, np.nan)
eff_c = pp.phasor_nearest_neighbor(g1_c_masked, s1_c_masked, fg_c, fs_c, values=fret_grid_1001, distance_max=0.05)

c1_c = mask_c & (((g1_c_med - 0.72)**2 + (s1_c_med - 0.44)**2) <= 0.04**2)
c2_c = mask_c & (((g1_c_med - 0.79)**2 + (s1_c_med - 0.39)**2) <= 0.04**2)

# Generate .r64 fixtures for Gate 3:
# (a) exact lossless zlib(int32(256) + raw .ref bytes)
ref_bytes = (hf / "cfp_and_cfp_yfp.ref").read_bytes()
r64_exact_path = work / "cfp_exact.r64"
r64_exact_path.write_bytes(zlib.compress((256).to_bytes(4, "little", signed=True) + ref_bytes, level=6))
# (b) lfdfiles.simfcsr64_write from phasorpy
r64_lfd_path = work / "cfp_lfdfiles.r64"
lfdfiles.simfcsr64_write(str(r64_lfd_path), raw_ref)

np.savez(
    work / "oracle_cfp_arrays.npz",
    c_raw_g1=g1_c_raw, c_raw_s1=s1_c_raw,
    c_med_g1=g1_c_med, c_med_s1=s1_c_med,
    c_valid_mask=mask_c.astype(np.uint8),
    c_tau_phi=tp_c, c_tau_mod=tm_c, c_tau_norm=tn_c,
    c_fret_e=eff_c,
)

# Also record binary raw dumps of embryo & fluorescein so Node can read without TIFF deps OR read via shared tiff.js
oracle = {
    "container_image": "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016",
    "versions": {"numpy": np.__version__, "phasorpy": __import__("phasorpy").__version__, "lfdfiles": lfdfiles.__version__},
    "gate1": gate1,
    "example1": {
        "ref_h1": [float(g_r[0]), float(s_r[0])],
        "ref_h2": [float(g_r[1]), float(s_r[1])],
        "valid_pixels": int(mask_e.sum()),
        "outside_semicircle": int(((s1_med < 0) | (m2_e > g1_med + 1e-12))[mask_e].sum()),
        "outside_unit_disk": int((m2_e > 1.0)[mask_e].sum()),
        "whole": {
            "g": summarize(g1_med, mask_e),
            "s": summarize(s1_med, mask_e),
            "tauPhiNs": summarize(tp_e, mask_e),
            "tauModNs": summarize(tm_e, mask_e),
            "tauNormNs": summarize(tn_e, mask_e),
            "deltaTauNs": summarize(dt_e, mask_e),
        },
        "cursor1": {
            "count": int(c1_e.sum()),
            "tauPhiNs": summarize(tp_e, c1_e),
            "tauModNs": summarize(tm_e, c1_e),
        },
        "cursor2": {
            "count": int(c2_e.sum()),
            "tauPhiNs": summarize(tp_e, c2_e),
            "tauModNs": summarize(tm_e, c2_e),
        },
    },
    "example2": {
        "f32_reader_max_diff": max(f32_max_dg, f32_max_ds),
        "valid_pixels": int(mask_c.sum()),
        "outside_semicircle": int(((s1_c_med < 0) | (m2_c > g1_c_med + 1e-12))[mask_c].sum()),
        "outside_unit_disk": int((m2_c > 1.0)[mask_c].sum()),
        "donor_lifetime_ns": tau_d,
        "fret_mapped_pixels": int(np.isfinite(eff_c).sum()),
        "whole": {
            "g": summarize(g1_c_med, mask_c),
            "s": summarize(s1_c_med, mask_c),
            "tauPhiNs": summarize(tp_c, mask_c),
            "tauModNs": summarize(tm_c, mask_c),
            "tauNormNs": summarize(tn_c, mask_c),
            "deltaTauNs": summarize(dt_c, mask_c),
            "fretEfficiency": summarize(eff_c, mask_c),
        },
        "cursor1": {
            "count": int(c1_c.sum()),
            "tauPhiNs": summarize(tp_c, c1_c),
            "fretEfficiency": summarize(eff_c, c1_c),
        },
        "cursor2": {
            "count": int(c2_c.sum()),
            "tauPhiNs": summarize(tp_c, c2_c),
            "fretEfficiency": summarize(eff_c, c2_c),
        },
    },
}
(work / "oracle_python.json").write_text(json.dumps(oracle, indent=2), encoding="utf-8")
print("PYTHON_ORACLE_OK")
"""

NODE_RUNNER = r"""
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [workDir, repoRoot] = process.argv.slice(2);
const pkg = await import(pathToFileURL(path.join(repoRoot, "packages/flim-phasor/src/index.js")).href);
const tiff = await import(pathToFileURL(path.join(repoRoot, "packages/components/src/file-io/tiff.js")).href);

const pyOracle = JSON.parse(readFileSync(path.join(workDir, "oracle_python.json"), "utf8"));
const hfDir = path.join(workDir, "hf_upload");

// --- GATE 1 ---
let maxNormErr = 0;
for (const pt of pyOracle.gate1.continuous.normalLifetime) {
  const h1 = pkg.phasorToNormalLifetime(pt.g, pt.s, 80.0, 1);
  const h2 = pkg.phasorToNormalLifetime(pt.g, pt.s, 80.0, 2);
  maxNormErr = Math.max(maxNormErr, Math.abs(h1 - pt.h1), Math.abs(h2 - pt.h2));
}

let maxFretErr = 0;
const fretCases = [
  { id: "f1_bg0_h1", h: 1, tauD: 2.5, f_fret: 1.0, f_bg: 0.0, bgG: 0.0, bgS: 0.0 },
  { id: "f1_bg01_h1", h: 1, tauD: 1.2418470786, f_fret: 1.0, f_bg: 0.1, bgG: 0.60, bgS: 0.41 },
  { id: "f075_bg02_h1", h: 1, tauD: 2.5, f_fret: 0.75, f_bg: 0.2, bgG: 0.50, bgS: 0.30 },
  { id: "f1_bg01_h2", h: 2, tauD: 2.5, f_fret: 1.0, f_bg: 0.1, bgG: 0.30, bgS: 0.20 },
];
for (const fc of fretCases) {
  const traj = pkg.computeFretTrajectory({
    frequencyMhz: 80.0,
    harmonic: fc.h,
    donorLifetimeNs: fc.tauD,
    donorFretting: fc.f_fret,
    donorBackground: fc.f_bg,
    backgroundG: fc.bgG,
    backgroundS: fc.bgS,
    steps: 101,
  });
  const ref = pyOracle.gate1.fret[fc.id];
  for (let i = 0; i < 101; i++) {
    maxFretErr = Math.max(maxFretErr, Math.abs(traj.g[i] - ref.g[i]), Math.abs(traj.s[i] - ref.s[i]));
  }
}

let maxDiscreteErr = 0;
const N = 64;
const dt = (1000.0 / 80.0) / N;
for (const tau of [0.5, 2.0, 4.0]) {
  const sig = new Float64Array(N);
  for (let k = 0; k < N; k++) sig[k] = Math.exp((-k * dt) / tau);
  const p1 = pkg.phasorFromSignal1D(sig, 1);
  const p2 = pkg.phasorFromSignal1D(sig, 2);
  const ref = pyOracle.gate1.discrete[`tau_${tau.toFixed(1)}`];
  maxDiscreteErr = Math.max(
    maxDiscreteErr,
    Math.abs(p1.g - ref.h1[0]), Math.abs(p1.s - ref.h1[1]),
    Math.abs(p2.g - ref.h2[0]), Math.abs(p2.s - ref.h2[1]),
  );
}

let maxBandlimitedErr = 0;
const blRef = Float64Array.from(pyOracle.gate1.bandlimited.ref);
for (const [tauStr, arr] of Object.entries(pyOracle.gate1.bandlimited.samples)) {
  const tau = Number(tauStr);
  for (const h of [1, 2]) {
    const res = pkg.analyzeFlimPhasor(
      { kind: "tcspc", bins: N, height: 1, width: 1, data: Float64Array.from(arr), referenceDecay: blRef },
      { frequencyMhz: 80.0, harmonic: h, referenceLifetimeNs: 4.0, intensityMin: 0, medianSize: 1, medianRepeat: 0 },
    );
    maxBandlimitedErr = Math.max(
      maxBandlimitedErr,
      Math.abs(res.tauPhi[0] - tau),
      Math.abs(res.tauMod[0] - tau),
      Math.abs(res.tauNorm[0] - tau),
    );
  }
}

// --- GATE 2a: Example 1 ---
const embryoBuf = readFileSync(path.join(hfDir, "embryo_tcspc_256.tif"));
const fluorBuf = readFileSync(path.join(hfDir, "fluorescein_ref_64.tif"));
const embryoStack = await tiff.readTiffStack(embryoBuf.buffer.slice(embryoBuf.byteOffset, embryoBuf.byteOffset + embryoBuf.byteLength));
const fluorStack = await tiff.readTiffStack(fluorBuf.buffer.slice(fluorBuf.byteOffset, fluorBuf.byteOffset + fluorBuf.byteLength));
const refDecay = pkg.sumReferenceDecay(fluorStack.data, fluorStack.pages, fluorStack.height, fluorStack.width);

const ex1 = pkg.analyzeFlimPhasor(
  {
    kind: "tcspc",
    bins: embryoStack.pages,
    height: embryoStack.height,
    width: embryoStack.width,
    data: embryoStack.data,
    referenceDecay: refDecay,
  },
  {
    frequencyMhz: 80.0,
    harmonic: 1,
    referenceLifetimeNs: 4.0,
    intensityMin: 100,
    medianSize: 3,
    medianRepeat: 2,
    enableFret: false,
    cursor1G: 0.68, cursor1S: 0.31, cursor1R: 0.06,
    cursor2G: 0.78, cursor2S: 0.23, cursor2R: 0.06,
  },
);
const ex1h2 = pkg.analyzeFlimPhasor(
  {
    kind: "tcspc",
    bins: embryoStack.pages,
    height: embryoStack.height,
    width: embryoStack.width,
    data: embryoStack.data,
    referenceDecay: refDecay,
  },
  {
    frequencyMhz: 80.0,
    harmonic: 2,
    referenceLifetimeNs: 4.0,
    intensityMin: 100,
    medianSize: 3,
    medianRepeat: 2,
  },
);

// --- GATE 2b: Example 2 ---
const cfpBuf = readFileSync(path.join(hfDir, "cfp_and_cfp_yfp.ref"));
const cfpParsed = pkg.parseSimfcsRef(cfpBuf);
const ex2 = pkg.analyzeFlimPhasor(
  { kind: "simfcs", ...cfpParsed },
  {
    frequencyMhz: 80.0,
    harmonic: 1,
    intensityMin: 9000,
    medianSize: 3,
    medianRepeat: 2,
    enableFret: true,
    donorG: 0.72, donorS: 0.45,
    backgroundG: 0.60, backgroundS: 0.41,
    donorBackground: 0.1, donorFretting: 1.0,
    fretMaxDist: 0.05,
    cursor1G: 0.72, cursor1S: 0.44, cursor1R: 0.04,
    cursor2G: 0.79, cursor2S: 0.39, cursor2R: 0.04,
  },
);

// --- GATE 3: Format (.r64), scaling invariance, circular shift invariance, guards ---
const r64ExactBuf = readFileSync(path.join(workDir, "cfp_exact.r64"));
const r64Exact = await pkg.parseSimfcsR64(r64ExactBuf);
let r64ExactMaxDiff = 0;
for (let i = 0; i < cfpParsed.intensity.length; i++) {
  r64ExactMaxDiff = Math.max(
    r64ExactMaxDiff,
    Math.abs(r64Exact.intensity[i] - cfpParsed.intensity[i]),
    Math.abs(r64Exact.harmonics[1].g[i] - cfpParsed.harmonics[1].g[i]),
    Math.abs(r64Exact.harmonics[1].s[i] - cfpParsed.harmonics[1].s[i]),
  );
}
const r64LfdBuf = readFileSync(path.join(workDir, "cfp_lfdfiles.r64"));
const r64Lfd = await pkg.parseSimfcsR64(r64LfdBuf);
let r64LfdMaxDiff = 0;
for (let i = 0; i < cfpParsed.intensity.length; i++) {
  r64LfdMaxDiff = Math.max(
    r64LfdMaxDiff,
    Math.abs(r64Lfd.harmonics[1].g[i] - cfpParsed.harmonics[1].g[i]),
    Math.abs(r64Lfd.harmonics[1].s[i] - cfpParsed.harmonics[1].s[i]),
  );
}

// Photon scaling invariance (x 17.5 on a 16x16 subcrop)
const subH = 16, subW = 16, bins = embryoStack.pages;
const subRaw = new Float64Array(bins * subH * subW);
const subScaled = new Float64Array(bins * subH * subW);
const subShifted = new Float64Array(bins * subH * subW);
const refShifted = new Float64Array(bins);
const shiftBins = 13;
for (let k = 0; k < bins; k++) {
  const ks = (k + shiftBins) % bins;
  refShifted[ks] = refDecay[k];
  for (let y = 0; y < subH; y++) {
    for (let x = 0; x < subW; x++) {
      const v = embryoStack.data[k * 256 * 256 + (y + 60) * 256 + (x + 60)];
      subRaw[k * subH * subW + y * subW + x] = v;
      subScaled[k * subH * subW + y * subW + x] = v * 17.5;
      subShifted[ks * subH * subW + y * subW + x] = v;
    }
  }
}
const sBase = pkg.analyzeFlimPhasor(
  { kind: "tcspc", bins, height: subH, width: subW, data: subRaw, referenceDecay: refDecay },
  { frequencyMhz: 80, harmonic: 1, referenceLifetimeNs: 4.0, intensityMin: 0, medianSize: 1, medianRepeat: 0 },
);
const sMul = pkg.analyzeFlimPhasor(
  { kind: "tcspc", bins, height: subH, width: subW, data: subScaled, referenceDecay: refDecay },
  { frequencyMhz: 80, harmonic: 1, referenceLifetimeNs: 4.0, intensityMin: 0, medianSize: 1, medianRepeat: 0 },
);
const sShift = pkg.analyzeFlimPhasor(
  { kind: "tcspc", bins, height: subH, width: subW, data: subShifted, referenceDecay: refShifted },
  { frequencyMhz: 80, harmonic: 1, referenceLifetimeNs: 4.0, intensityMin: 0, medianSize: 1, medianRepeat: 0 },
);
let scaleMaxDiff = 0;
let shiftMaxDiff = 0;
for (let i = 0; i < subH * subW; i++) {
  if (Number.isFinite(sBase.g[i])) {
    scaleMaxDiff = Math.max(scaleMaxDiff, Math.abs(sBase.g[i] - sMul.g[i]), Math.abs(sBase.s[i] - sMul.s[i]));
    shiftMaxDiff = Math.max(shiftMaxDiff, Math.abs(sBase.g[i] - sShift.g[i]), Math.abs(sBase.s[i] - sShift.s[i]));
  }
}

// Guards
let h2AbsentRejected = false;
try {
  pkg.analyzeFlimPhasor({ kind: "simfcs", ...cfpParsed }, { frequencyMhz: 80, harmonic: 2, intensityMin: 9000 });
} catch {
  h2AbsentRejected = true;
}
let binMismatchRejected = false;
try {
  pkg.analyzeFlimPhasor(
    { kind: "tcspc", bins, height: subH, width: subW, data: subRaw, referenceDecay: new Float64Array(bins - 1).fill(1) },
    { frequencyMhz: 80, harmonic: 1, referenceLifetimeNs: 4.0 },
  );
} catch {
  binMismatchRejected = true;
}
const uncalRes = pkg.analyzeFlimPhasor(
  { kind: "tcspc", bins, height: subH, width: subW, data: subRaw },
  { frequencyMhz: 80, harmonic: 1, intensityMin: 0, medianSize: 1, medianRepeat: 0 },
);
const uncalFlagged = uncalRes.summary.calibrated === false && uncalRes.summary.warnings.some((w) => /uncalibrated/i.test(w));

// Export raw float64 binary arrays for pixel-by-pixel check in Python
function writeF64(name, arr) {
  writeFileSync(path.join(workDir, name), Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
}
writeF64("js_e_raw_g1.f64", ex1.rawG);
writeF64("js_e_raw_s1.f64", ex1.rawS);
writeF64("js_e_raw_g2.f64", ex1h2.rawG);
writeF64("js_e_raw_s2.f64", ex1h2.rawS);
writeF64("js_e_cal_g1.f64", ex1.calG);
writeF64("js_e_cal_s1.f64", ex1.calS);
writeF64("js_e_cal_g2.f64", ex1h2.calG);
writeF64("js_e_cal_s2.f64", ex1h2.calS);
writeF64("js_e_med_g1.f64", ex1.g);
writeF64("js_e_med_s1.f64", ex1.s);
writeF64("js_e_tau_phi.f64", ex1.tauPhi);
writeF64("js_e_tau_mod.f64", ex1.tauMod);
writeF64("js_e_tau_norm.f64", ex1.tauNorm);

writeF64("js_c_raw_g1.f64", ex2.rawG);
writeF64("js_c_raw_s1.f64", ex2.rawS);
writeF64("js_c_med_g1.f64", ex2.g);
writeF64("js_c_med_s1.f64", ex2.s);
writeF64("js_c_tau_phi.f64", ex2.tauPhi);
writeF64("js_c_tau_mod.f64", ex2.tauMod);
writeF64("js_c_tau_norm.f64", ex2.tauNorm);
writeF64("js_c_fret_e.f64", ex2.fretEfficiency);

const jsReport = {
  gate1: { maxNormErr, maxFretErr, maxDiscreteErr, maxBandlimitedErr },
  gate3: {
    r64ExactMaxDiff,
    r64LfdMaxDiff,
    scaleMaxDiff,
    shiftMaxDiff,
    h2AbsentRejected,
    binMismatchRejected,
    uncalFlagged,
  },
  example1: ex1.summary,
  example2: ex2.summary,
};
writeFileSync(path.join(workDir, "js_report.json"), JSON.stringify(jsReport, null, 2));
console.log("NODE_RUNNER_OK");
"""

COMPARE_PY = r"""
import json, math
from pathlib import Path
import numpy as np

work = Path("/work")
py = json.loads((work / "oracle_python.json").read_text())
js = json.loads((work / "js_report.json").read_text())
earr = np.load(work / "oracle_arrays.npz")
carr = np.load(work / "oracle_cfp_arrays.npz")

def max_diff_f64(py_arr, js_name, mask=None):
    ja = np.fromfile(str(work / js_name), dtype="<f8").reshape(py_arr.shape)
    if mask is None:
        m = np.isfinite(py_arr) & np.isfinite(ja)
        assert np.array_equal(np.isfinite(py_arr), np.isfinite(ja)), f"NaN mask mismatch on {js_name}"
    else:
        m = mask & np.isfinite(py_arr) & np.isfinite(ja)
        assert np.array_equal(np.isfinite(py_arr[mask]), np.isfinite(ja[mask])), f"NaN mask mismatch in masked {js_name}"
    return float(np.max(np.abs(py_arr[m] - ja[m]))) if m.any() else 0.0

e_mask = np.isfinite(earr["e_med_g1"]) & np.isfinite(earr["e_tau_norm"])
g2a = {
    "raw_g1": max_diff_f64(earr["e_raw_g1"], "js_e_raw_g1.f64"),
    "raw_s1": max_diff_f64(earr["e_raw_s1"], "js_e_raw_s1.f64"),
    "raw_g2": max_diff_f64(earr["e_raw_g2"], "js_e_raw_g2.f64"),
    "raw_s2": max_diff_f64(earr["e_raw_s2"], "js_e_raw_s2.f64"),
    "cal_g1": max_diff_f64(earr["e_cal_g1"], "js_e_cal_g1.f64"),
    "cal_s1": max_diff_f64(earr["e_cal_s1"], "js_e_cal_s1.f64"),
    "cal_g2": max_diff_f64(earr["e_cal_g2"], "js_e_cal_g2.f64"),
    "cal_s2": max_diff_f64(earr["e_cal_s2"], "js_e_cal_s2.f64"),
    "med_g1": max_diff_f64(earr["e_med_g1"], "js_e_med_g1.f64"),
    "med_s1": max_diff_f64(earr["e_med_s1"], "js_e_med_s1.f64"),
}
# Check lifetimes on Python's valid mask (never JS's mask, so JS cannot silently blank pixels!)
g2a["tau_phi"] = max_diff_f64(earr["e_tau_phi"], "js_e_tau_phi.f64", earr["e_valid_mask"].astype(bool))
g2a["tau_mod"] = max_diff_f64(earr["e_tau_mod"], "js_e_tau_mod.f64", earr["e_valid_mask"].astype(bool))
g2a["tau_norm"] = max_diff_f64(earr["e_tau_norm"], "js_e_tau_norm.f64", earr["e_valid_mask"].astype(bool))

g2b = {
    "raw_g1": max_diff_f64(carr["c_raw_g1"], "js_c_raw_g1.f64"),
    "raw_s1": max_diff_f64(carr["c_raw_s1"], "js_c_raw_s1.f64"),
    "med_g1": max_diff_f64(carr["c_med_g1"], "js_c_med_g1.f64"),
    "med_s1": max_diff_f64(carr["c_med_s1"], "js_c_med_s1.f64"),
    "tau_phi": max_diff_f64(carr["c_tau_phi"], "js_c_tau_phi.f64", carr["c_valid_mask"].astype(bool)),
    "tau_mod": max_diff_f64(carr["c_tau_mod"], "js_c_tau_mod.f64", carr["c_valid_mask"].astype(bool)),
    "tau_norm": max_diff_f64(carr["c_tau_norm"], "js_c_tau_norm.f64", carr["c_valid_mask"].astype(bool)),
    "fret_e": max_diff_f64(carr["c_fret_e"], "js_c_fret_e.f64"),
}

out = {"gate2a_pixel_max_err": g2a, "gate2b_pixel_max_err": g2b}
(work / "pixel_parity.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
print("COMPARE_OK")
"""


def run_docker_py(work_dir: Path, script: str) -> None:
    cmd = [
        "docker", "run", "--rm", "-i", "--network", "none",
        "--user", f"{os.getuid()}:{os.getgid()}",
        "-e", "PYTHONPATH=/work/pydeps",
        "-e", "MPLCONFIGDIR=/tmp/mpl",
        "-v", f"{work_dir}:/work",
        PINNED_IMAGE,
        "python", "-",
    ]
    res = subprocess.run(cmd, input=script, text=True, capture_output=True)
    if res.returncode != 0:
        sys.stderr.write(res.stdout + "\n" + res.stderr + "\n")
        raise SystemExit(f"Container python failed (exit {res.returncode})")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--work-dir", required=True, help="Scratch dir containing pydeps/ and hf_upload/")
    parser.add_argument("--write-fixture", action="store_true", help="Write/update committed offline oracle fixture")
    args = parser.parse_args()

    work_dir = Path(args.work_dir).resolve()
    hf_dir = work_dir / "hf_upload"
    if not (hf_dir / "embryo_tcspc_256.tif").exists():
        raise SystemExit(f"Missing prepared examples in {hf_dir}; run prepare_example.py first.")

    # 1. Run Python/PhasorPy oracle in pinned offline container
    run_docker_py(work_dir, CONTAINER_PY)

    # 2. Run host Node against actual @neurodesk/flim-phasor package
    runner_js = work_dir / "run_js_oracle.mjs"
    runner_js.write_text(NODE_RUNNER, encoding="utf-8")
    res = subprocess.run(["node", str(runner_js), str(work_dir), str(REPO_ROOT)], text=True, capture_output=True)
    if res.returncode != 0:
        sys.stderr.write(res.stdout + "\n" + res.stderr + "\n")
        raise SystemExit(f"Node runner failed (exit {res.returncode})")

    # 3. Run pixel-by-pixel comparison in pinned container
    run_docker_py(work_dir, COMPARE_PY)

    py = json.loads((work_dir / "oracle_python.json").read_text())
    js = json.loads((work_dir / "js_report.json").read_text())
    pix = json.loads((work_dir / "pixel_parity.json").read_text())

    # --- Assert Gate 1 ---
    g1 = js["gate1"]
    assert g1["maxNormErr"] <= 1e-13, f"Gate 1 normal lifetime err: {g1['maxNormErr']}"
    assert g1["maxFretErr"] <= 1e-13, f"Gate 1 FRET trajectory err: {g1['maxFretErr']}"
    assert g1["maxDiscreteErr"] <= 1e-12, f"Gate 1 discrete exp err: {g1['maxDiscreteErr']}"
    assert g1["maxBandlimitedErr"] <= 1e-12, f"Gate 1 bandlimited cal err: {g1['maxBandlimitedErr']}"
    print(
        f"GATE 1 PASS: maxNormErr={g1['maxNormErr']:.2e}, maxFretErr={g1['maxFretErr']:.2e}, "
        f"maxDiscreteErr={g1['maxDiscreteErr']:.2e}, maxBandlimitedErr={g1['maxBandlimitedErr']:.2e}"
    )

    # --- Assert Gate 2 ---
    e1_max = max(pix["gate2a_pixel_max_err"].values())
    e2_max = max(pix["gate2b_pixel_max_err"].values())
    assert e1_max <= 1e-12, f"Gate 2a pixel parity exceeded 1e-12: {pix['gate2a_pixel_max_err']}"
    assert e2_max <= 1e-12, f"Gate 2b pixel parity exceeded 1e-12: {pix['gate2b_pixel_max_err']}"
    assert py["example2"]["f32_reader_max_diff"] <= 1e-6
    assert js["example1"]["qc"]["validPixels"] == py["example1"]["valid_pixels"] == 53219
    assert js["example1"]["qc"]["outsideSemicircleCount"] == py["example1"]["outside_semicircle"] == 0
    assert js["example1"]["qc"]["outsideUnitDiskCount"] == py["example1"]["outside_unit_disk"] == 0
    assert js["example1"]["cursors"][0]["pixelCount"] == py["example1"]["cursor1"]["count"] == 26367
    assert js["example1"]["cursors"][1]["pixelCount"] == py["example1"]["cursor2"]["count"] == 15203
    assert js["example2"]["qc"]["validPixels"] == py["example2"]["valid_pixels"] == 4094
    assert js["example2"]["qc"]["outsideSemicircleCount"] == py["example2"]["outside_semicircle"] == 731
    assert js["example2"]["qc"]["outsideUnitDiskCount"] == py["example2"]["outside_unit_disk"] == 0
    assert js["example2"]["fret"]["mappedPixels"] == py["example2"]["fret_mapped_pixels"] == 4087
    assert js["example2"]["cursors"][0]["pixelCount"] == py["example2"]["cursor1"]["count"] == 1421
    assert js["example2"]["cursors"][1]["pixelCount"] == py["example2"]["cursor2"]["count"] == 2567

    # Also assert Python vs JS summary statistics (median, q25, q75, iqr) match to <= 1e-12
    for ex_name in ("example1", "example2"):
        for metric_key, py_stat in py[ex_name]["whole"].items():
            js_stat = js[ex_name]["whole"][metric_key]
            assert js_stat["count"] == py_stat["count"], f"{ex_name}.whole.{metric_key} count mismatch"
            for field in ("median", "q25", "q75", "iqr"):
                assert abs(js_stat[field] - py_stat[field]) <= 1e-12, f"{ex_name}.whole.{metric_key}.{field} mismatch"
        for c_idx, c_key in enumerate(("cursor1", "cursor2")):
            for metric_key, py_stat in py[ex_name][c_key].items():
                if metric_key == "count":
                    continue
                js_stat = js[ex_name]["cursors"][c_idx][metric_key]
                assert js_stat["count"] == py_stat["count"], f"{ex_name}.{c_key}.{metric_key} count mismatch"
                for field in ("median", "q25", "q75", "iqr"):
                    assert abs(js_stat[field] - py_stat[field]) <= 1e-12, f"{ex_name}.{c_key}.{metric_key}.{field} mismatch"
    print(
        f"GATE 2 PASS: embryo_max_pixel_err={e1_max:.2e} (n={js['example1']['qc']['validPixels']}), "
        f"cfp_max_pixel_err={e2_max:.2e} (n={js['example2']['qc']['validPixels']}, fret_mapped={js['example2']['fret']['mappedPixels']}, "
        f"f32_phasorpy_diff={py['example2']['f32_reader_max_diff']:.2e})"
    )

    # --- Assert Gate 3 ---
    g3 = js["gate3"]
    assert g3["r64ExactMaxDiff"] == 0.0, f"Gate 3 .r64 exact diff: {g3['r64ExactMaxDiff']}"
    assert g3["r64LfdMaxDiff"] <= 1e-6, f"Gate 3 .r64 lfdfiles diff: {g3['r64LfdMaxDiff']}"
    assert g3["scaleMaxDiff"] <= 1e-12, f"Gate 3 scale invariance diff: {g3['scaleMaxDiff']}"
    assert g3["shiftMaxDiff"] <= 1e-12, f"Gate 3 shift invariance diff: {g3['shiftMaxDiff']}"
    assert g3["h2AbsentRejected"] and g3["binMismatchRejected"] and g3["uncalFlagged"]
    print(
        f"GATE 3 PASS: r64_exact={g3['r64ExactMaxDiff']:.1e}, r64_lfd={g3['r64LfdMaxDiff']:.2e}, "
        f"scale_inv={g3['scaleMaxDiff']:.2e}, shift_inv={g3['shiftMaxDiff']:.2e}, guards=all_ok"
    )

    fixture = {
        "schemaVersion": 1,
        "containerImage": PINNED_IMAGE,
        "referenceVersions": py["versions"],
        "assets": {
            "embryo_tcspc_256.tif": {
                "bytes": (hf_dir / "embryo_tcspc_256.tif").stat().st_size,
                "sha256": sha256_file(hf_dir / "embryo_tcspc_256.tif"),
            },
            "fluorescein_ref_64.tif": {
                "bytes": (hf_dir / "fluorescein_ref_64.tif").stat().st_size,
                "sha256": sha256_file(hf_dir / "fluorescein_ref_64.tif"),
            },
            "cfp_and_cfp_yfp.ref": {
                "bytes": (hf_dir / "cfp_and_cfp_yfp.ref").stat().st_size,
                "sha256": sha256_file(hf_dir / "cfp_and_cfp_yfp.ref"),
            },
        },
        "gate1MaxErrors": g1,
        "gate2PixelMaxErrors": {
            "embryo": pix["gate2a_pixel_max_err"],
            "cfp": pix["gate2b_pixel_max_err"],
            "cfpPhasorpyFloat32Diff": py["example2"]["f32_reader_max_diff"],
        },
        "gate3": g3,
        "example1": {
            "validPixels": js["example1"]["qc"]["validPixels"],
            "outsideSemicircleCount": js["example1"]["qc"]["outsideSemicircleCount"],
            "outsideUnitDiskCount": js["example1"]["qc"]["outsideUnitDiskCount"],
            "calibration": js["example1"]["calibration"],
            "whole": {
                "gMedian": js["example1"]["whole"]["g"]["median"],
                "sMedian": js["example1"]["whole"]["s"]["median"],
                "tauPhiNsMedian": js["example1"]["whole"]["tauPhiNs"]["median"],
                "tauModNsMedian": js["example1"]["whole"]["tauModNs"]["median"],
                "tauNormNsMedian": js["example1"]["whole"]["tauNormNs"]["median"],
                "deltaTauNsMedian": js["example1"]["whole"]["deltaTauNs"]["median"],
            },
            "cursors": [
                {
                    "id": c["id"],
                    "pixelCount": c["pixelCount"],
                    "tauPhiNsMedian": c["tauPhiNs"]["median"],
                    "tauModNsMedian": c["tauModNs"]["median"],
                }
                for c in js["example1"]["cursors"]
            ],
        },
        "example2": {
            "validPixels": js["example2"]["qc"]["validPixels"],
            "outsideSemicircleCount": js["example2"]["qc"]["outsideSemicircleCount"],
            "outsideUnitDiskCount": js["example2"]["qc"]["outsideUnitDiskCount"],
            "donorLifetimeNs": js["example2"]["fret"]["donorLifetimeNs"],
            "fretMappedPixels": js["example2"]["fret"]["mappedPixels"],
            "whole": {
                "gMedian": js["example2"]["whole"]["g"]["median"],
                "sMedian": js["example2"]["whole"]["s"]["median"],
                "tauPhiNsMedian": js["example2"]["whole"]["tauPhiNs"]["median"],
                "tauModNsMedian": js["example2"]["whole"]["tauModNs"]["median"],
                "tauNormNsMedian": js["example2"]["whole"]["tauNormNs"]["median"],
                "fretEfficiencyMedian": js["example2"]["whole"]["fretEfficiency"]["median"],
                "fretEfficiencyQ25": js["example2"]["whole"]["fretEfficiency"]["q25"],
                "fretEfficiencyQ75": js["example2"]["whole"]["fretEfficiency"]["q75"],
            },
            "cursors": [
                {
                    "id": c["id"],
                    "pixelCount": c["pixelCount"],
                    "tauPhiNsMedian": c["tauPhiNs"]["median"],
                    "fretEfficiencyMedian": c["fretEfficiency"]["median"],
                    "fretEfficiencyQ25": c["fretEfficiency"]["q25"],
                    "fretEfficiencyQ75": c["fretEfficiency"]["q75"],
                }
                for c in js["example2"]["cursors"]
            ],
        },
    }

    if args.write_fixture:
        FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE_PATH.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote fixture {FIXTURE_PATH}")

    if not FIXTURE_PATH.exists():
        raise SystemExit(f"Gate 4 FAILED: missing committed fixture {FIXTURE_PATH}")

    committed = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    for k in ("validPixels", "outsideSemicircleCount", "outsideUnitDiskCount"):
        assert committed["example1"][k] == fixture["example1"][k]
        assert committed["example2"][k] == fixture["example2"][k]
    for ex in ("example1", "example2"):
        for mk, mv in fixture[ex]["whole"].items():
            assert abs(committed[ex]["whole"][mk] - mv) <= 1e-12, f"Gate 4 mismatch {ex}.whole.{mk}"
        for idx, c in enumerate(fixture[ex]["cursors"]):
            assert committed[ex]["cursors"][idx]["pixelCount"] == c["pixelCount"]
            assert abs(committed[ex]["cursors"][idx]["tauPhiNsMedian"] - c["tauPhiNsMedian"]) <= 1e-12
    print("GATE 4 PASS: committed offline fixture matches live container verification within tolerance")


if __name__ == "__main__":
    main()
