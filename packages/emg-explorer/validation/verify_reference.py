#!/usr/bin/env python3
"""4-gate pinned-container reference oracle for @neurodesk/emg-explorer.

Runs Python/NumPy/SciPy (numpy==2.2.4, scipy==1.15.2) inside the pinned container image
(offline, host UID/GID) and invokes the actual JS implementation in packages/emg-explorer
via host Node.js.

Gates:
  Gate 1 — Analytical & synthetic ground truth (seed 42):
           - 80 Hz integer-cycle tone: MNF=80.0 Hz, MDF vs SciPy, raw Hilbert constancy <= 1e-9*A
           - 60+140 Hz equal-amplitude two-tone: MNF=100.0 Hz, MDF vs SciPy <= 1e-4 Hz
           - 50 Hz and 60 Hz IIR notch (Q=30, fs=1000): interior 10 s attenuation <= -60 dB,
             passband 80 Hz loss < 0.5 dB
           - Linearly chirped contraction (130 -> 70 Hz over 30 s) both (a) padded with 3 s rest
             at each end AND (b) continuous 30 s without rest (continuousActivity fallback):
             recovers MDF & MNF slope -2.0 Hz/s within <= 0.1 Hz/s, R^2 > 0.99
           - Deterministic 3-burst band-limited Gaussian train ([2.0-4.0 s], [6.0-8.5 s],
             [11.0-13.0 s], 20 dB SNR, seed 42): exact 3 bursts, onset/offset error <= 30 ms
  Gate 2 — Real-data SciPy 1.15.2 parity on ALL 8 channels of HipBridgeEMG (e83df390-phe-1.csv.gz)
           and BOTH channels of Biceps Pushups Set 4 (biceps-pushups-fatigue.csv.gz):
           - Conditioned waveform, RMS, rectified LP, Hilbert envelopes <= 1e-8 uV
           - TKEO smoothed envelope <= 1e-5 + 1e-8 * max(tkeo) uV^2
           - In-band Welch PSD (bins > 1e-12 * max) relative error <= 1e-10
           - Burst boundaries exact integer sample match (0 sample error), onset/offset <= 1e-12 s
           - MDF, MNF, SNR, fatigue slopes / R^2 / p-values <= 1e-10
  Gate 3 — Invariance & failure guards:
           - mV vs uV unit conversion (x1000) relative <= 1e-10
           - Arbitrary amplitude scaling (x3.7): freq/SNR/bursts invariant <= 1e-10,
             RMS linear (x3.7), PSD/TKEO quadratic (x3.7^2)
           - Sign-flip invariance (-x) <= 1e-11
           - Malformed input & edge guards (ragged CSV, blank cell, NaN, BOM-less UTF-16,
             irregular timestamps, Nyquist violation, N < 64, 100% flatline, < 0.25 s record)
  Gate 4 — Committed offline fixture matches live container + Node verification within tolerance.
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
FIXTURE_PATH = REPO_ROOT / "packages/emg-explorer/test/fixtures/emg-explorer-oracle-reference.json"

EXPECTED_EX1_SHA256 = "fbca95bdddf6ddabbced2c772c15f213f164edb2773361676e13292b94e785de"
EXPECTED_EX2_SHA256 = "e5539f84e78fa60ab980a549890adc5e7ec16ca9894ae63fb09c22e70817bc06"

CONTAINER_PY = r"""
import csv, gzip, json, math
from pathlib import Path
import numpy as np
from scipy import signal, stats

work = Path("/work")
hf = work / "hf-upload"
if not (hf / "e83df390-phe-1.csv.gz").exists():
    hf = work / "data"

def choose_nperseg(fs, seg_len):
    if seg_len < 16:
        return 0
    max_p2 = 1 << (int(math.floor(math.log2(seg_len))))
    target = max(64, min(4096, 1 << int(round(math.log2(max(16.0, 0.5 * fs))))))
    return min(target, max_p2)

def moving_rms(x, win):
    n = len(x)
    win = max(1, int(round(win)))
    half = win // 2
    right = win - half
    cs = np.concatenate(([0.0], np.cumsum(x * x)))
    idx = np.arange(n)
    a = np.maximum(0, idx - half)
    b = np.minimum(n, idx + right)
    return np.sqrt(np.maximum(0.0, (cs[b] - cs[a]) / (b - a)))

def band_metrics(f, pxx, low, high):
    m = (f >= low) & (f <= high)
    fb, pb = f[m], pxx[m]
    if len(fb) < 2:
        return None, None, 0.0
    cum = np.concatenate(([0.0], np.cumsum(0.5 * (pb[:-1] + pb[1:]) * np.diff(fb))))
    tot = float(cum[-1])
    if not (tot > 0 and math.isfinite(tot)):
        return None, None, 0.0
    mnf = float(np.trapezoid(fb * pb, fb) / tot)
    half = 0.5 * tot
    idx = int(np.searchsorted(cum, half, side="left"))
    if idx <= 0:
        mdf = float(fb[0])
    elif idx >= len(fb):
        mdf = float(fb[-1])
    else:
        seg = cum[idx] - cum[idx - 1]
        frac = (half - cum[idx - 1]) / seg if seg > 0 else 0.0
        mdf = float(fb[idx - 1] + frac * (fb[idx] - fb[idx - 1]))
    return mdf, mnf, tot

def detect_dropout(raw, min_run=20):
    n = len(raw)
    mask = np.zeros(n, dtype=bool)
    raw_same = np.zeros(n, dtype=bool)
    i = 0
    while i < n:
        j = i + 1
        while j < n and raw[j] == raw[i]:
            raw_same[j] = True
            j += 1
        if (j - i) >= min_run:
            mask[i:j] = True
        i = j
    return mask, raw_same, int(mask.sum())

def line_noise_ratio(x_dc, fs, f0):
    if fs <= 2 * (f0 + 6) or len(x_dc) < 64:
        return None
    nperseg = min(4096, 1 << int(math.floor(math.log2(len(x_dc)))))
    f, pxx = signal.welch(x_dc, fs=fs, window="hann", nperseg=nperseg, noverlap=nperseg // 2, detrend="constant", scaling="density")
    pm = (f >= f0 - 1.0) & (f <= f0 + 1.0)
    fm = ((f >= f0 - 5.0) & (f <= f0 - 2.0)) | ((f >= f0 + 2.0) & (f <= f0 + 5.0))
    if not np.any(pm) or not np.any(fm):
        return None
    med = float(np.median(pxx[fm]))
    return float(np.max(pxx[pm]) / med) if med > 0 else None

def analyze_channel_py(raw, scale_factor, fs, low=20.0, high=450.0, notch=0.0, notch_q=30.0,
                       rms_ms=100.0, lp_hz=6.0, tkeo_lp=50.0, k=10.0, merge_ms=150.0, min_burst_ms=200.0,
                       fat_win=2.0, fat_step=2.0):
    scaled = raw * scale_factor
    n = len(scaled)
    dur = n / fs
    dmask, raw_same, dcount = detect_dropout(raw)
    x_dc = scaled - np.mean(scaled)
    ln50 = line_noise_ratio(x_dc, fs, 50.0)
    ln60 = line_noise_ratio(x_dc, fs, 60.0)

    sos_bp = signal.butter(4, [low, high], btype="bandpass", fs=fs, output="sos")
    cond = signal.sosfiltfilt(sos_bp, x_dc)
    if notch > 0:
        bn, an = signal.iirnotch(notch, notch_q, fs=fs)
        cond = signal.filtfilt(bn, an, cond)

    env_rms = moving_rms(cond, max(1, int(round(rms_ms * fs / 1000.0))))
    sos_lp = signal.butter(4, lp_hz, btype="lowpass", fs=fs, output="sos")
    env_lp = np.maximum(0.0, signal.sosfiltfilt(sos_lp, np.abs(cond)))
    env_hilb = np.abs(signal.hilbert(cond))

    abs_tkeo = np.zeros(n, dtype=np.float64)
    abs_tkeo[1:-1] = np.abs(cond[1:-1] ** 2 - cond[:-2] * cond[2:])
    sos_tlp = signal.butter(4, tkeo_lp, btype="lowpass", fs=fs, output="sos")
    tkeo_env = np.maximum(0.0, signal.sosfiltfilt(sos_tlp, abs_tkeo))

    # Dropout-safe auto baseline
    primary_win = min(1.0, max(0.25, 0.25 * dur))
    configs = [(primary_win, 0.25 if primary_win >= 0.75 else 0.1)]
    if primary_win > 0.25:
        configs.append((0.25, 0.1))
    best_rms = math.inf
    b_start = -1
    b_end = -1
    for wsec, ssec in configs:
        wlen = min(n, max(2, int(round(wsec * fs))))
        step = max(1, int(round(ssec * fs)))
        for s in range(0, n - wlen + 1, step):
            if np.mean(dmask[s:s + wlen]) > 0.05:
                continue
            r = float(np.sqrt(np.mean(cond[s:s + wlen] ** 2)))
            if r > 0 and r < best_rms:
                best_rms = r
                b_start = s
                b_end = s + wlen
        if b_start >= 0:
            break

    peak_rms = float(np.max(env_rms))
    continuous = (peak_rms > 0) and (best_rms > 0.5 * peak_rms)

    base_t = tkeo_env[b_start:b_end]
    mu0 = float(np.mean(base_t))
    sd0 = float(np.std(base_t, ddof=1)) if len(base_t) > 1 else 0.0
    thr = mu0 + k * sd0

    active = (~dmask) & (tkeo_env > thr)
    pad_a = np.r_[False, active, False]
    da = np.diff(pad_a.astype(int))
    st_a = np.where(da == 1)[0]
    en_a = np.where(da == -1)[0]
    merge_n = int(round(merge_ms * fs / 1000.0))
    merged = []
    for s, e in zip(st_a, en_a):
        s, e = int(s), int(e)
        if merged and (s - merged[-1][1]) <= merge_n and not np.any(dmask[merged[-1][1]:s]):
            merged[-1][1] = e
        else:
            merged.append([s, e])

    min_n = int(round(min_burst_ms * fs / 1000.0))
    bursts = []
    for s, e in merged:
        if (e - s) < min_n:
            continue
        if np.mean(dmask[s:e]) > 0.05:
            continue
        seg = cond[s:e]
        mr = float(np.sqrt(np.mean(seg ** 2)))
        if mr < 2.0 * best_rms:
            continue
        iemg = float(np.trapezoid(np.abs(seg), dx=1.0 / fs))
        b_mdf = b_mnf = None
        if len(seg) >= 64:
            nps = choose_nperseg(fs, len(seg))
            if nps >= 16:
                fb, pb = signal.welch(seg, fs=fs, window="hann", nperseg=nps, noverlap=nps // 2, detrend="constant", scaling="density")
                b_mdf, b_mnf, _ = band_metrics(fb, pb, low, high)
        bursts.append({
            "onsetSample": s, "offsetSample": e,
            "onsetSec": s / fs, "offsetSec": e / fs, "durationSec": (e - s) / fs,
            "meanRms": mr, "peakRms": float(np.max(env_rms[s:e])), "iEmg": iemg,
            "mdfHz": b_mdf, "mnfHz": b_mnf,
        })

    # Whole Welch PSD
    nps_whole = choose_nperseg(fs, n)
    f_w, p_w = signal.welch(cond, fs=fs, window="hann", nperseg=nps_whole, noverlap=nps_whole // 2, detrend="constant", scaling="density")
    w_mdf, w_mnf, w_pow = band_metrics(f_w, p_w, low, high)

    # SNR
    if bursts:
        act_sq = np.concatenate([cond[b["onsetSample"]:b["offsetSample"]] ** 2 for b in bursts])
        act_rms = float(np.sqrt(np.mean(act_sq)))
    else:
        act_rms = float(np.sort(env_rms)[min(n - 1, int(math.floor(0.9 * (n - 1))))])
    snr_db = float(20.0 * math.log10(act_rms / best_rms)) if best_rms > 0 and act_rms > 0 else None

    # Contiguous fatigue
    if continuous:
        seg_s, seg_e = 0, n
    elif bursts:
        longest = max(bursts, key=lambda b: b["offsetSample"] - b["onsetSample"])
        seg_s, seg_e = longest["onsetSample"], longest["offsetSample"]
    else:
        seg_s, seg_e = 0, 0

    w_n = int(round(fat_win * fs))
    s_n = int(round(fat_step * fs))
    cands = []
    max_w_rms = 0.0
    if seg_e - seg_s >= w_n:
        for st in range(seg_s, seg_e - w_n + 1, s_n):
            en = st + w_n
            if np.mean(dmask[st:en]) > 0.05:
                continue
            r = float(np.sqrt(np.mean(cond[st:en] ** 2)))
            if r > max_w_rms:
                max_w_rms = r
            cands.append((st, en, r))
    gate = 0.25 * max_w_rms if continuous else max(3.0 * best_rms, 0.25 * max_w_rms)
    nps_f = choose_nperseg(fs, w_n)
    fwins = []
    t0 = None
    for st, en, r in cands:
        if r < gate or r <= 0:
            continue
        ff, pp = signal.welch(cond[st:en], fs=fs, window="hann", nperseg=nps_f, noverlap=nps_f // 2, detrend="constant", scaling="density")
        mdf_i, mnf_i, pow_i = band_metrics(ff, pp, low, high)
        if mdf_i is None:
            continue
        ctr = (st + w_n / 2.0) / fs
        if t0 is None:
            t0 = ctr
        fwins.append({"centerSec": ctr, "elapsedSec": ctr - t0, "rms": r, "mdfHz": mdf_i, "mnfHz": mnf_i})

    fat = {"status": "insufficient_active_windows", "windowCount": len(fwins), "mdf": None, "mnf": None, "rms": None}
    if len(fwins) >= 4:
        xs = np.array([w["elapsedSec"] for w in fwins])
        rm = stats.linregress(xs, [w["mdfHz"] for w in fwins])
        rn = stats.linregress(xs, [w["mnfHz"] for w in fwins])
        rr = stats.linregress(xs, [w["rms"] for w in fwins])
        fat = {
            "status": "ok",
            "windowCount": len(fwins),
            "mdf": {"slopePerSec": float(rm.slope), "intercept": float(rm.intercept), "r2": float(rm.rvalue ** 2), "pValue": float(rm.pvalue)},
            "mnf": {"slopePerSec": float(rn.slope), "intercept": float(rn.intercept), "r2": float(rn.rvalue ** 2), "pValue": float(rn.pvalue)},
            "rms": {"slopePerSec": float(rr.slope), "intercept": float(rr.intercept), "r2": float(rr.rvalue ** 2), "pValue": float(rr.pvalue)},
        }

    return {
        "dropoutSamples": dcount,
        "dropoutPct": 100.0 * dcount / n,
        "ln50": ln50,
        "ln60": ln60,
        "baseStartSample": b_start,
        "baseRms": best_rms,
        "continuous": continuous,
        "snrDb": snr_db,
        "peakRms": peak_rms,
        "peakLp": float(np.max(env_lp)),
        "peakHilb": float(np.max(env_hilb)),
        "wholeMdfHz": w_mdf,
        "wholeMnfHz": w_mnf,
        "wholeBandPower": w_pow,
        "bursts": bursts,
        "fatigue": fat,
        "arrays": {
            "cond": cond, "env_rms": env_rms, "env_lp": env_lp,
            "env_hilb": env_hilb, "tkeo": tkeo_env, "psd_f": f_w, "psd_p": p_w,
        },
    }

# Gate 1 synthetic generators (deterministic seed 42)
fs = 1000.0
rng = np.random.default_rng(42)

# 1a: 80 Hz integer-cycle tone (4 s = 320 cycles, amplitude 3.0)
t_tone = np.arange(4000, dtype=np.float64) / fs
tone80 = 3.0 * np.cos(2.0 * np.pi * 80.0 * t_tone)
f80, p80 = signal.welch(tone80, fs=fs, window="hann", nperseg=512, noverlap=256, detrend="constant", scaling="density")
mdf80, mnf80, _ = band_metrics(f80, p80, 20.0, 450.0)
hilb80_err = float(np.max(np.abs(np.abs(signal.hilbert(tone80)) - 3.0)))

# 1b: Equal-amplitude two-tone (60 + 140 Hz, 4 s, raw)
twotone = np.cos(2.0 * np.pi * 60.0 * t_tone) + np.cos(2.0 * np.pi * 140.0 * t_tone)
f2t, p2t = signal.welch(twotone, fs=fs, window="hann", nperseg=512, noverlap=256, detrend="constant", scaling="density")
mdf2t, mnf2t, _ = band_metrics(f2t, p2t, 20.0, 450.0)

# 1c: 50 Hz and 60 Hz notch attenuation on 10 s tones (trim 1 s edges)
t10 = np.arange(10000, dtype=np.float64) / fs
notch_results = {}
for f0 in (50.0, 60.0):
    bn, an = signal.iirnotch(f0, 30.0, fs=fs)
    sig_f0 = np.sin(2.0 * np.pi * f0 * t10)
    out_f0 = signal.filtfilt(bn, an, sig_f0)
    atten_db = float(20.0 * math.log10(np.sqrt(np.mean(out_f0[1000:-1000] ** 2)) / np.sqrt(np.mean(sig_f0[1000:-1000] ** 2))))
    sig_80 = np.sin(2.0 * np.pi * 80.0 * t10)
    out_80 = signal.filtfilt(bn, an, sig_80)
    pass_db = float(20.0 * math.log10(np.sqrt(np.mean(out_80[1000:-1000] ** 2)) / np.sqrt(np.mean(sig_80[1000:-1000] ** 2))))
    notch_results[str(int(f0))] = {"attenDb": atten_db, "pass80Db": pass_db}

# 1d: Linear chirp 130 -> 70 Hz over 30 s (padded with 3 s noise rest each end, AND continuous 30 s)
t_chirp = np.arange(30000, dtype=np.float64) / fs
chirp_core = 100.0 * signal.chirp(t_chirp, f0=130.0, f1=70.0, t1=30.0, method="linear")
chirp_padded = np.concatenate([
    rng.normal(0.0, 2.0, 3000),
    chirp_core + rng.normal(0.0, 2.0, 30000),
    rng.normal(0.0, 2.0, 3000),
])
chirp_cont = chirp_core + rng.normal(0.0, 2.0, 30000)

# 1e: 3-burst band-limited Gaussian train ([2.0-4.0 s], [6.0-8.5 s], [11.0-13.0 s], 20 dB SNR)
n_b = 16000
sos_syn = signal.butter(4, [40.0, 180.0], btype="bandpass", fs=fs, output="sos")
noise_b = signal.sosfiltfilt(sos_syn, rng.normal(0.0, 1.0, n_b))
noise_b = noise_b / np.std(noise_b) * 5.0
burst_sig = signal.sosfiltfilt(sos_syn, rng.normal(0.0, 1.0, n_b))
burst_sig = burst_sig / np.std(burst_sig) * 50.0  # 20 dB SNR
true_spans = [(2.0, 4.0), (6.0, 8.5), (11.0, 13.0)]
synth_burst = noise_b.copy()
for a, b in true_spans:
    synth_burst[int(a * fs):int(b * fs)] += burst_sig[int(a * fs):int(b * fs)]

# Save synthetic inputs to /work/oracle-synth for host Node to read identically
sdir = work / "oracle-synth"
sdir.mkdir(parents=True, exist_ok=True)
np.save(sdir / "tone80.npy", tone80)
np.save(sdir / "twotone.npy", twotone)
np.save(sdir / "chirp_padded.npy", chirp_padded)
np.save(sdir / "chirp_cont.npy", chirp_cont)
np.save(sdir / "synth_burst.npy", synth_burst)

# Also write compact CSVs for Node analyzeEmg
def write_csv(path, name, arr):
    with open(path, "w", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["time_s", name])
        for i, v in enumerate(arr):
            w.writerow([f"{i/1000:.3f}", f"{v:.12g}"])

write_csv(sdir / "chirp_padded.csv", "chirp_uV", chirp_padded)
write_csv(sdir / "chirp_cont.csv", "chirp_uV", chirp_cont)
write_csv(sdir / "synth_burst.csv", "burst_uV", synth_burst)

py_chirp_padded = analyze_channel_py(chirp_padded, 1.0, 1000.0)
py_chirp_cont = analyze_channel_py(chirp_cont, 1.0, 1000.0)
py_synth_burst = analyze_channel_py(synth_burst, 1.0, 1000.0)

# Gate 2: Real Example 1 (HipBridgeEMG, mV -> uV, notch=0) and Example 2 (Pushups Set 4, uV, notch=0)
with gzip.open(hf / "e83df390-phe-1.csv.gz", "rt") as f:
    r = csv.reader(f)
    hdr1 = next(r)
    data1 = np.array([[float(v) for v in row] for row in r], dtype=np.float64)

ex1_py = []
ex1_arrays = {}
for j, name in enumerate(hdr1[2:]):
    res = analyze_channel_py(data1[:, j + 2], 1000.0, 1000.0, notch=0.0)
    arrs = res.pop("arrays")
    ex1_arrays[f"ch{j}"] = arrs
    res["name"] = name
    ex1_py.append(res)

with gzip.open(hf / "biceps-pushups-fatigue.csv.gz", "rt") as f:
    r = csv.reader(f)
    hdr2 = next(r)
    data2 = np.array([[float(v) for v in row] for row in r], dtype=np.float64)

ex2_py = []
ex2_arrays = {}
for j, name in enumerate(hdr2[1:]):
    res = analyze_channel_py(data2[:, j + 1], 1.0, 1000.0, notch=0.0)
    arrs = res.pop("arrays")
    ex2_arrays[f"ch{j}"] = arrs
    res["name"] = name
    ex2_py.append(res)

# Save binary float64 reference arrays for exact element-wise Node parity check
adir = work / "oracle-arrays"
adir.mkdir(parents=True, exist_ok=True)
for prefix, grp in [("ex1", ex1_arrays), ("ex2", ex2_arrays)]:
    for ch_key, arrs in grp.items():
        for k, v in arrs.items():
            np.asarray(v, dtype="<f8").tofile(adir / f"{prefix}_{ch_key}_{k}.f64")

summary = {
    "gate1_py": {
        "tone80": {"mdfHz": mdf80, "mnfHz": mnf80, "hilbertMaxErr": hilb80_err},
        "twotone": {"mdfHz": mdf2t, "mnfHz": mnf2t},
        "notch": notch_results,
        "chirp_padded": {"fatigue": py_chirp_padded["fatigue"], "continuous": py_chirp_padded["continuous"]},
        "chirp_cont": {"fatigue": py_chirp_cont["fatigue"], "continuous": py_chirp_cont["continuous"]},
        "synth_burst": {"bursts": py_synth_burst["bursts"]},
    },
    "ex1_py": ex1_py,
    "ex2_py": ex2_py,
}
(work / "py_oracle.json").write_text(json.dumps(summary, indent=2))
print("PY_ORACLE_OK")
"""

NODE_JS = r"""
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const workDir = process.argv[2];
const pkgIndexUrl = pathToFileURL(process.argv[3]).href;
const {
  analyzeEmg,
  biquadFiltfilt,
  computeBandSpectralMetrics,
  computeHilbertEnvelope,
  designIirNotch,
  parseEmgInput,
  welchPsd,
} = await import(pkgIndexUrl);
const py = JSON.parse(readFileSync(join(workDir, 'py_oracle.json'), 'utf8'));
const hfDir = join(workDir, 'hf-upload');
const sdir = join(workDir, 'oracle-synth');
const adir = join(workDir, 'oracle-arrays');

function readF64(path) {
  const buf = readFileSync(path);
  return new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
}

function maxAbs(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

function maxRelInBand(freqs, a, b, low, high) {
  let maxVal = 0;
  for (let i = 0; i < freqs.length; i += 1) {
    if (freqs[i] >= low && freqs[i] <= high && b[i] > maxVal) maxVal = b[i];
  }
  const floor = 1e-12 * maxVal;
  let m = 0;
  for (let i = 0; i < freqs.length; i += 1) {
    if (freqs[i] >= low && freqs[i] <= high && b[i] > floor) {
      const rel = Math.abs(a[i] - b[i]) / b[i];
      if (rel > m) m = rel;
    }
  }
  return m;
}

// === GATE 1 ===
const fs = 1000;
const tone80 = new Float64Array(4000);
const twotone = new Float64Array(4000);
for (let i = 0; i < 4000; i += 1) {
  const t = i / fs;
  tone80[i] = 3.0 * Math.cos(2 * Math.PI * 80 * t);
  twotone[i] = Math.cos(2 * Math.PI * 60 * t) + Math.cos(2 * Math.PI * 140 * t);
}
const w80 = welchPsd(tone80, fs, { nperseg: 512, noverlap: 256 });
const m80 = computeBandSpectralMetrics(w80.freqs, w80.psd, 20, 450);
const h80 = computeHilbertEnvelope(tone80);
let h80Err = 0;
for (let i = 0; i < h80.length; i += 1) {
  const e = Math.abs(h80[i] - 3.0);
  if (e > h80Err) h80Err = e;
}

const w2t = welchPsd(twotone, fs, { nperseg: 512, noverlap: 256 });
const m2t = computeBandSpectralMetrics(w2t.freqs, w2t.psd, 20, 450);

const notchJs = {};
for (const f0 of [50, 60]) {
  const { b, a } = designIirNotch(f0, 30, fs);
  const sig = new Float64Array(10000);
  const sig80 = new Float64Array(10000);
  for (let i = 0; i < 10000; i += 1) {
    const t = i / fs;
    sig[i] = Math.sin(2 * Math.PI * f0 * t);
    sig80[i] = Math.sin(2 * Math.PI * 80 * t);
  }
  const out = biquadFiltfilt(b, a, sig);
  const out80 = biquadFiltfilt(b, a, sig80);
  const rmsSlice = (arr) => {
    let s = 0;
    for (let i = 1000; i < 9000; i += 1) s += arr[i] * arr[i];
    return Math.sqrt(s / 8000);
  };
  notchJs[String(f0)] = {
    attenDb: 20 * Math.log10(rmsSlice(out) / rmsSlice(sig)),
    pass80Db: 20 * Math.log10(rmsSlice(out80) / rmsSlice(sig80)),
  };
}

const chirpPaddedRes = await analyzeEmg(readFileSync(join(sdir, 'chirp_padded.csv'), 'utf8'), { inputUnit: 'uV' });
const chirpContRes = await analyzeEmg(readFileSync(join(sdir, 'chirp_cont.csv'), 'utf8'), { inputUnit: 'uV' });
const synthBurstRes = await analyzeEmg(readFileSync(join(sdir, 'synth_burst.csv'), 'utf8'), { inputUnit: 'uV' });

const trueSpans = [[2.0, 4.0], [6.0, 8.5], [11.0, 13.0]];
const detectedBursts = synthBurstRes.channels[0].bursts;
let maxEdgeErrMs = Infinity;
if (detectedBursts.length === 3) {
  maxEdgeErrMs = 0;
  for (let i = 0; i < 3; i += 1) {
    const e1 = Math.abs(detectedBursts[i].onsetSec - trueSpans[i][0]) * 1000;
    const e2 = Math.abs(detectedBursts[i].offsetSec - trueSpans[i][1]) * 1000;
    maxEdgeErrMs = Math.max(maxEdgeErrMs, e1, e2);
  }
}

const gate1 = {
  tone80MnfErrHz: Math.abs(m80.mnfHz - 80.0),
  tone80MdfVsPyHz: Math.abs(m80.mdfHz - py.gate1_py.tone80.mdfHz),
  tone80HilbertMaxErr: h80Err,
  twotoneMnfErrHz: Math.abs(m2t.mnfHz - 100.0),
  twotoneMdfVsPyHz: Math.abs(m2t.mdfHz - py.gate1_py.twotone.mdfHz),
  notch50AttenDb: notchJs['50'].attenDb,
  notch50Pass80Db: notchJs['50'].pass80Db,
  notch60AttenDb: notchJs['60'].attenDb,
  notch60Pass80Db: notchJs['60'].pass80Db,
  chirpPaddedMdfSlope: chirpPaddedRes.channels[0].fatigue.mdf.slopePerSec,
  chirpPaddedMnfSlope: chirpPaddedRes.channels[0].fatigue.mnf.slopePerSec,
  chirpPaddedMdfR2: chirpPaddedRes.channels[0].fatigue.mdf.r2,
  chirpContContinuous: chirpContRes.channels[0].baseline.continuousActivity,
  chirpContMdfSlope: chirpContRes.channels[0].fatigue.mdf.slopePerSec,
  chirpContMnfSlope: chirpContRes.channels[0].fatigue.mnf.slopePerSec,
  chirpContMdfR2: chirpContRes.channels[0].fatigue.mdf.r2,
  synthBurstCount: detectedBursts.length,
  synthBurstMaxEdgeErrMs: maxEdgeErrMs,
};

// === GATE 2: Real Data Parity ===
const ex1Bytes = readFileSync(join(hfDir, 'e83df390-phe-1.csv.gz'));
const ex1Res = await analyzeEmg(ex1Bytes, { filename: 'e83df390-phe-1.csv.gz', inputUnit: 'mV', notchHz: 0 });
const ex2Bytes = readFileSync(join(hfDir, 'biceps-pushups-fatigue.csv.gz'));
const ex2Res = await analyzeEmg(ex2Bytes, { filename: 'biceps-pushups-fatigue.csv.gz', inputUnit: 'uV', notchHz: 0 });

function compareDataset(prefix, jsRes, pyList) {
  let maxCond = 0;
  let maxRms = 0;
  let maxLp = 0;
  let maxHilb = 0;
  let maxTkeoRel = 0;
  let maxPsdRel = 0;
  let maxMetricErr = 0;
  let maxBurstSampleErr = 0;
  let maxFatigueErr = 0;
  const channelsSummary = [];

  for (let c = 0; c < jsRes.channels.length; c += 1) {
    const jc = jsRes.channels[c];
    const pc = pyList[c];
    const pCond = readF64(join(adir, `${prefix}_ch${c}_cond.f64`));
    const pRms = readF64(join(adir, `${prefix}_ch${c}_env_rms.f64`));
    const pLp = readF64(join(adir, `${prefix}_ch${c}_env_lp.f64`));
    const pHilb = readF64(join(adir, `${prefix}_ch${c}_env_hilb.f64`));
    const pTkeo = readF64(join(adir, `${prefix}_ch${c}_tkeo.f64`));
    const pPsdF = readF64(join(adir, `${prefix}_ch${c}_psd_f.f64`));
    const pPsdP = readF64(join(adir, `${prefix}_ch${c}_psd_p.f64`));

    maxCond = Math.max(maxCond, maxAbs(jc.series.conditioned, pCond));
    maxRms = Math.max(maxRms, maxAbs(jc.series.envelopeRms, pRms));
    maxLp = Math.max(maxLp, maxAbs(jc.series.envelopeRectifiedLp, pLp));
    maxHilb = Math.max(maxHilb, maxAbs(jc.series.envelopeHilbert, pHilb));
    let tMax = 0;
    for (let i = 0; i < pTkeo.length; i += 1) if (pTkeo[i] > tMax) tMax = pTkeo[i];
    const tAbs = maxAbs(jc.series.tkeoEnvelope, pTkeo);
    maxTkeoRel = Math.max(maxTkeoRel, tAbs / (1e-5 + tMax));
    maxPsdRel = Math.max(maxPsdRel, maxRelInBand(pPsdF, jc.series.psdValues, pPsdP, 20, 450));

    maxMetricErr = Math.max(
      maxMetricErr,
      Math.abs(jc.summary.wholeMdfHz - pc.wholeMdfHz),
      Math.abs(jc.summary.wholeMnfHz - pc.wholeMnfHz),
      Math.abs(jc.qc.snrDb - pc.snrDb),
      Math.abs(jc.qc.baselineRms - pc.baseRms),
      Math.abs(jc.summary.peakRms - pc.peakRms),
    );

    if (jc.bursts.length !== pc.bursts.length) {
      maxBurstSampleErr = 999999;
    } else {
      for (let b = 0; b < jc.bursts.length; b += 1) {
        maxBurstSampleErr = Math.max(
          maxBurstSampleErr,
          Math.abs(jc.bursts[b].onsetSample - pc.bursts[b].onsetSample),
          Math.abs(jc.bursts[b].offsetSample - pc.bursts[b].offsetSample),
        );
      }
    }

    if (jc.fatigue.status !== pc.fatigue.status) {
      maxFatigueErr = 999999;
    } else if (jc.fatigue.status === 'ok') {
      maxFatigueErr = Math.max(
        maxFatigueErr,
        Math.abs(jc.fatigue.mdf.slopePerSec - pc.fatigue.mdf.slopePerSec),
        Math.abs(jc.fatigue.mdf.r2 - pc.fatigue.mdf.r2),
        Math.abs(jc.fatigue.mdf.pValue - pc.fatigue.mdf.pValue),
        Math.abs(jc.fatigue.mnf.slopePerSec - pc.fatigue.mnf.slopePerSec),
        Math.abs(jc.fatigue.mnf.r2 - pc.fatigue.mnf.r2),
        Math.abs(jc.fatigue.mnf.pValue - pc.fatigue.mnf.pValue),
      );
    }

    channelsSummary.push({
      name: jc.name,
      dropoutPct: Number(jc.qc.dropoutPct.toFixed(4)),
      baselineStartSec: jc.baseline.startSec,
      baselineRms: Number(jc.qc.baselineRms.toFixed(6)),
      snrDb: Number(jc.qc.snrDb.toFixed(6)),
      peakRms: Number(jc.summary.peakRms.toFixed(6)),
      wholeMdfHz: Number(jc.summary.wholeMdfHz.toFixed(6)),
      wholeMnfHz: Number(jc.summary.wholeMnfHz.toFixed(6)),
      burstCount: jc.bursts.length,
      bursts: jc.bursts.map((b) => ({
        onsetSample: b.onsetSample,
        offsetSample: b.offsetSample,
        meanRms: Number(b.meanRms.toFixed(4)),
      })),
      fatigueStatus: jc.fatigue.status,
      fatigueWindows: jc.fatigue.windowCount,
      mdfSlopeHzPerSec: jc.fatigue.mdf ? Number(jc.fatigue.mdf.slopePerSec.toFixed(6)) : null,
      mdfR2: jc.fatigue.mdf ? Number(jc.fatigue.mdf.r2.toFixed(6)) : null,
      mdfPValue: jc.fatigue.mdf ? Number(jc.fatigue.mdf.pValue.toFixed(6)) : null,
      mnfSlopeHzPerSec: jc.fatigue.mnf ? Number(jc.fatigue.mnf.slopePerSec.toFixed(6)) : null,
      mnfR2: jc.fatigue.mnf ? Number(jc.fatigue.mnf.r2.toFixed(6)) : null,
      mnfPValue: jc.fatigue.mnf ? Number(jc.fatigue.mnf.pValue.toFixed(6)) : null,
    });
  }

  return {
    maxCondAbsUv: maxCond,
    maxRmsAbsUv: maxRms,
    maxLpAbsUv: maxLp,
    maxHilbAbsUv: maxHilb,
    maxTkeoRel,
    maxPsdRel,
    maxMetricErr,
    maxBurstSampleErr,
    maxFatigueErr,
    channels: channelsSummary,
  };
}

const gate2 = {
  example1: compareDataset('ex1', ex1Res, py.ex1_py),
  example2: compareDataset('ex2', ex2Res, py.ex2_py),
};

// === GATE 3: Invariance & Failure Guards ===
const parsed2 = await parseEmgInput(ex2Bytes, { filename: 'biceps-pushups-fatigue.csv.gz', inputUnit: 'uV' });
// 3a: Unit conversion mV vs uV (divide raw by 1000, set inputUnit='mV')
const ch0ScaledMv = parsed2.rawChannels[0].map((v) => v / 1000);
const resMv = await analyzeEmg(
  {
    ...parsed2,
    inputUnit: 'mV',
    outputUnit: 'µV',
    unitScaleFactor: 1000,
    channelNames: [parsed2.channelNames[0]],
    channels: [ch0ScaledMv.map((v) => v * 1000)],
    rawChannels: [ch0ScaledMv],
  },
  { inputUnit: 'mV', notchHz: 0 },
);
const baseCh0 = ex2Res.channels[0];
const mvCh0 = resMv.channels[0];
const unitScaleMaxRel = Math.max(
  Math.abs(mvCh0.summary.wholeMdfHz - baseCh0.summary.wholeMdfHz) / baseCh0.summary.wholeMdfHz,
  Math.abs(mvCh0.summary.peakRms - baseCh0.summary.peakRms) / baseCh0.summary.peakRms,
  Math.abs(mvCh0.qc.snrDb - baseCh0.qc.snrDb) / Math.abs(baseCh0.qc.snrDb),
);

// 3b: Arbitrary amplitude scaling x3.7
const scale37 = 3.7;
const ch0x37 = parsed2.rawChannels[0].map((v) => v * scale37);
const res37 = await analyzeEmg(
  {
    ...parsed2,
    channelNames: [parsed2.channelNames[0]],
    channels: [ch0x37],
    rawChannels: [ch0x37],
  },
  { inputUnit: 'uV', notchHz: 0 },
);
const c37 = res37.channels[0];
const scale37InvariantMaxRel = Math.max(
  Math.abs(c37.summary.wholeMdfHz - baseCh0.summary.wholeMdfHz) / baseCh0.summary.wholeMdfHz,
  Math.abs(c37.summary.wholeMnfHz - baseCh0.summary.wholeMnfHz) / baseCh0.summary.wholeMnfHz,
  Math.abs(c37.qc.snrDb - baseCh0.qc.snrDb) / Math.abs(baseCh0.qc.snrDb),
  Math.abs(c37.fatigue.mdf.slopePerSec - baseCh0.fatigue.mdf.slopePerSec) / Math.abs(baseCh0.fatigue.mdf.slopePerSec),
);
const scale37RmsRatioErr = Math.abs(c37.summary.peakRms / baseCh0.summary.peakRms - scale37) / scale37;
const scale37PowRatioErr = Math.abs(c37.summary.wholeBandPower / baseCh0.summary.wholeBandPower - scale37 * scale37) / (scale37 * scale37);

// 3c: Sign flip (-x)
const ch0Neg = parsed2.rawChannels[0].map((v) => -v);
const resNeg = await analyzeEmg(
  {
    ...parsed2,
    channelNames: [parsed2.channelNames[0]],
    channels: [ch0Neg],
    rawChannels: [ch0Neg],
  },
  { inputUnit: 'uV', notchHz: 0 },
);
const cNeg = resNeg.channels[0];
const signFlipMaxRel = Math.max(
  Math.abs(cNeg.summary.wholeMdfHz - baseCh0.summary.wholeMdfHz) / baseCh0.summary.wholeMdfHz,
  Math.abs(cNeg.summary.peakRms - baseCh0.summary.peakRms) / baseCh0.summary.peakRms,
  Math.abs(cNeg.qc.snrDb - baseCh0.qc.snrDb) / Math.abs(baseCh0.qc.snrDb),
);

// 3d: Failure guards
async function mustReject(fn) {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}
const guards = {
  raggedCsv: await mustReject(() => parseEmgInput('time_s,ch1\n0,1\n0.001,2,3\n')),
  blankCell: await mustReject(() => parseEmgInput('time_s,ch1\n0,1\n0.001,\n')),
  nanCell: await mustReject(() => parseEmgInput('time_s,ch1\n0,1\n0.001,NaN\n')),
  bomlessUtf16: await mustReject(() => parseEmgInput(new Uint8Array([0x74, 0x00, 0x2c, 0x00, 0x31, 0x00]))),
  irregularTime: await mustReject(() => parseEmgInput('time_s,ch1\n0,1\n0.001,2\n0.005,3\n0.006,4\n')),
  nyquistViolation: await mustReject(() =>
    analyzeEmg(readFileSync(join(sdir, 'chirp_cont.csv'), 'utf8'), { highCutHz: 500 }),
  ),
  tooShort: await mustReject(() => {
    const rows = ['time_s,ch1'];
    for (let i = 0; i < 40; i += 1) rows.push(`${(i / 1000).toFixed(3)},${Math.sin(i)}`);
    return analyzeEmg(rows.join('\n'), { inputUnit: 'uV' });
  }),
};

// Flatline & < 0.25 s graceful handling
const flatRows = ['time_s,flat,active'];
for (let i = 0; i < 1000; i += 1) {
  flatRows.push(`${(i / 1000).toFixed(3)},0,${(50 * Math.sin(2 * Math.PI * 80 * i / 1000)).toFixed(4)}`);
}
const flatRes = await analyzeEmg(flatRows.join('\n'), { inputUnit: 'uV' });
guards.flatlineGraceful = flatRes.channels[0].status === 'flatline' && flatRes.channels[1].status === 'ok';

const shortRows = ['time_s,ch1'];
for (let i = 0; i < 150; i += 1) {
  shortRows.push(`${(i / 1000).toFixed(3)},${(50 * Math.sin(2 * Math.PI * 80 * i / 1000)).toFixed(4)}`);
}
const shortRes = await analyzeEmg(shortRows.join('\n'), { inputUnit: 'uV' });
guards.shortRecordGraceful = shortRes.channels[0].status === 'short_recording' && shortRes.channels[0].bursts.length === 0;

const gate3 = {
  unitScaleMaxRel,
  scale37InvariantMaxRel,
  scale37RmsRatioErr,
  scale37PowRatioErr,
  signFlipMaxRel,
  guards,
};

writeFileSync(join(workDir, 'js_oracle.json'), JSON.stringify({ gate1, gate2, gate3 }, null, 2));
console.log('JS_ORACLE_OK');
"""


def check_sha256(path: Path, expected: str) -> None:
    actual = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != expected:
        raise RuntimeError(f"Checksum mismatch for {path}: got {actual}, expected {expected}")


def main() -> None:
    parser = argparse.ArgumentParser(description="4-gate pinned-container oracle for @neurodesk/emg-explorer.")
    parser.add_argument("--work-dir", type=Path, required=True, help="Directory with hf-upload/ (or data/) and pydeps/")
    parser.add_argument("--write-fixture", action="store_true", help="Write/update committed offline fixture JSON")
    args = parser.parse_args()

    work = args.work_dir.resolve()
    hf = work / "hf-upload"
    if not (hf / "e83df390-phe-1.csv.gz").exists():
        hf = work / "data"
    check_sha256(hf / "e83df390-phe-1.csv.gz", EXPECTED_EX1_SHA256)
    check_sha256(hf / "biceps-pushups-fatigue.csv.gz", EXPECTED_EX2_SHA256)

    # 1. Run Python/SciPy inside pinned offline container
    docker_cmd = [
        "docker", "run", "--rm", "-i", "--network", "none",
        "--user", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{work}:/work",
        "-e", "PYTHONPATH=/work/pydeps",
        PINNED_IMAGE, "python", "-",
    ]
    res_py = subprocess.run(docker_cmd, input=CONTAINER_PY, text=True, capture_output=True, check=False)
    if res_py.returncode != 0 or "PY_ORACLE_OK" not in res_py.stdout:
        print("Container stdout:", res_py.stdout, file=sys.stderr)
        print("Container stderr:", res_py.stderr, file=sys.stderr)
        sys.exit(1)

    # 2. Run JS implementation on host Node.js
    node_script = work / "run_js_oracle.mjs"
    node_script.write_text(NODE_JS, encoding="utf-8")
    res_js = subprocess.run(
        ["node", str(node_script), str(work), str(REPO_ROOT / "packages/emg-explorer/src/index.js")],
        cwd=str(REPO_ROOT),
        text=True,
        capture_output=True,
        check=False,
    )
    if res_js.returncode != 0 or "JS_ORACLE_OK" not in res_js.stdout:
        print("Node stdout:", res_js.stdout, file=sys.stderr)
        print("Node stderr:", res_js.stderr, file=sys.stderr)
        sys.exit(1)

    report = json.loads((work / "js_oracle.json").read_text(encoding="utf-8"))
    g1 = report["gate1"]
    g2_1 = report["gate2"]["example1"]
    g2_2 = report["gate2"]["example2"]
    g3 = report["gate3"]

    failures = []
    # Gate 1 checks
    if g1["tone80MnfErrHz"] > 0.1:
        failures.append(f"Gate 1: tone80 MNF err {g1['tone80MnfErrHz']} > 0.1 Hz")
    if g1["tone80MdfVsPyHz"] > 1e-10:
        failures.append(f"Gate 1: tone80 MDF vs SciPy {g1['tone80MdfVsPyHz']} > 1e-10 Hz")
    if g1["tone80HilbertMaxErr"] > 3e-9:
        failures.append(f"Gate 1: tone80 Hilbert err {g1['tone80HilbertMaxErr']} > 3e-9")
    if g1["twotoneMnfErrHz"] > 0.1:
        failures.append(f"Gate 1: twotone MNF err {g1['twotoneMnfErrHz']} > 0.1 Hz")
    if g1["twotoneMdfVsPyHz"] > 1e-4:
        failures.append(f"Gate 1: twotone MDF vs SciPy {g1['twotoneMdfVsPyHz']} > 1e-4 Hz")
    if g1["notch50AttenDb"] > -60.0 or abs(g1["notch50Pass80Db"]) > 0.5:
        failures.append(f"Gate 1: 50 Hz notch failed ({g1['notch50AttenDb']:.2f} dB, pass {g1['notch50Pass80Db']:.3f} dB)")
    if g1["notch60AttenDb"] > -60.0 or abs(g1["notch60Pass80Db"]) > 0.5:
        failures.append(f"Gate 1: 60 Hz notch failed ({g1['notch60AttenDb']:.2f} dB, pass {g1['notch60Pass80Db']:.3f} dB)")
    if abs(g1["chirpPaddedMdfSlope"] - (-2.0)) > 0.1 or g1["chirpPaddedMdfR2"] < 0.99:
        failures.append(f"Gate 1: padded chirp failed (slope={g1['chirpPaddedMdfSlope']}, R2={g1['chirpPaddedMdfR2']})")
    if not g1["chirpContContinuous"] or abs(g1["chirpContMdfSlope"] - (-2.0)) > 0.1 or g1["chirpContMdfR2"] < 0.99:
        failures.append(f"Gate 1: continuous chirp failed ({g1['chirpContContinuous']}, slope={g1['chirpContMdfSlope']}, R2={g1['chirpContMdfR2']})")
    if g1["synthBurstCount"] != 3 or g1["synthBurstMaxEdgeErrMs"] > 30.0:
        failures.append(f"Gate 1: 3-burst train failed (n={g1['synthBurstCount']}, maxErr={g1['synthBurstMaxEdgeErrMs']} ms)")

    # Gate 2 checks
    for label, g2 in [("Example 1", g2_1), ("Example 2", g2_2)]:
        if g2["maxCondAbsUv"] > 1e-8:
            failures.append(f"Gate 2 ({label}): cond err {g2['maxCondAbsUv']} > 1e-8 uV")
        if g2["maxRmsAbsUv"] > 1e-8:
            failures.append(f"Gate 2 ({label}): RMS err {g2['maxRmsAbsUv']} > 1e-8 uV")
        if g2["maxLpAbsUv"] > 1e-8:
            failures.append(f"Gate 2 ({label}): LP err {g2['maxLpAbsUv']} > 1e-8 uV")
        if g2["maxHilbAbsUv"] > 1e-8:
            failures.append(f"Gate 2 ({label}): Hilbert err {g2['maxHilbAbsUv']} > 1e-8 uV")
        if g2["maxTkeoRel"] > 1e-8:
            failures.append(f"Gate 2 ({label}): TKEO rel err {g2['maxTkeoRel']} > 1e-8")
        if g2["maxPsdRel"] > 1e-10:
            failures.append(f"Gate 2 ({label}): PSD rel err {g2['maxPsdRel']} > 1e-10")
        if g2["maxMetricErr"] > 1e-10:
            failures.append(f"Gate 2 ({label}): metric err {g2['maxMetricErr']} > 1e-10")
        if g2["maxBurstSampleErr"] != 0:
            failures.append(f"Gate 2 ({label}): burst sample err {g2['maxBurstSampleErr']} != 0")
        if g2["maxFatigueErr"] > 1e-10:
            failures.append(f"Gate 2 ({label}): fatigue err {g2['maxFatigueErr']} > 1e-10")

    # Gate 3 checks
    if g3["unitScaleMaxRel"] > 1e-10:
        failures.append(f"Gate 3: mV/uV scale err {g3['unitScaleMaxRel']} > 1e-10")
    if g3["scale37InvariantMaxRel"] > 1e-10 or g3["scale37RmsRatioErr"] > 1e-10 or g3["scale37PowRatioErr"] > 1e-10:
        failures.append(f"Gate 3: x3.7 scaling failed ({g3})")
    if g3["signFlipMaxRel"] > 1e-11:
        failures.append(f"Gate 3: sign flip err {g3['signFlipMaxRel']} > 1e-11")
    for k, ok in g3["guards"].items():
        if not ok:
            failures.append(f"Gate 3: guard {k} failed")

    fixture_payload = {
        "schemaVersion": 1,
        "pinnedImage": PINNED_IMAGE,
        "scipyVersion": "1.15.2",
        "numpyVersion": "2.2.4",
        "datasets": {
            "example1": {"filename": "e83df390-phe-1.csv.gz", "sha256": EXPECTED_EX1_SHA256},
            "example2": {"filename": "biceps-pushups-fatigue.csv.gz", "sha256": EXPECTED_EX2_SHA256},
        },
        "gate1": g1,
        "gate2": {
            "example1": {k: v for k, v in g2_1.items() if k != "channels"},
            "example2": {k: v for k, v in g2_2.items() if k != "channels"},
        },
        "gate3": g3,
        "example1Channels": g2_1["channels"],
        "example2Channels": g2_2["channels"],
    }

    if args.write_fixture:
        FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE_PATH.write_text(json.dumps(fixture_payload, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote fixture to {FIXTURE_PATH}")
    else:
        if not FIXTURE_PATH.exists():
            failures.append(f"Gate 4: committed fixture missing at {FIXTURE_PATH}")
        else:
            committed = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
            for key in ("example1Channels", "example2Channels"):
                if committed.get(key) != fixture_payload[key]:
                    failures.append(f"Gate 4: committed {key} differs from live verification")

    print(json.dumps(fixture_payload, indent=2))
    if failures:
        print("\nORACLE FAILED:", file=sys.stderr)
        for msg in failures:
            print("  -", msg, file=sys.stderr)
        sys.exit(1)
    print("\nALL 4 GATES PASSED!")


if __name__ == "__main__":
    main()
