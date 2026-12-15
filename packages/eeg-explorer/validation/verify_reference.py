#!/usr/bin/env python3
"""Independent Python/NumPy/SciPy reference verification for @neurodesk/eeg-explorer.

Suite 1: Recomputes the synthetic multi-tone benchmark (fs = 500 Hz, 20 mV DC offset,
         10 Hz + 22 Hz + 50 Hz mains, odd-order LP3, Welch nperseg=1000, STFT spectrogram,
         and Perrin 1989 spherical spline) directly with SciPy/NumPy, verifies exact match
         against test/fixtures/scipy-reference.json (or regenerates it via --write-fixture),
         and runs the offline JS package test suite.
Suite 2: Real CC0 64-channel 1024 Hz Eyes-Closed resting-state EDF (OpenNeuro ds003775@1.2.1,
         pinned at neurodeskorg/webapps@0b20de3eec996544836cb4617ada4df570d94878) verified
         end-to-end against independent Python/SciPy CAR, sosfiltfilt, Welch PSD, band power,
         IAF peak, IAF CoG, SEF95, and Perrin (1989) spherical spline topomap.
Suite 3: Real CC0 41-channel 512 Hz 24-bit BioSemi resting-state BDF (OpenNeuro ds002778@1.0.5,
         pinned at neurodeskorg/webapps@0b20de3eec996544836cb4617ada4df570d94878) verified
         end-to-end against independent Python/SciPy (24-bit decoding, EXG/Status exclusion,
         60 Hz notch, CAR, Welch, band power, IAF CoG, SEF95, and Perrin topomap).
"""

from __future__ import annotations

import hashlib
import json
import math
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import numpy as np
from scipy.signal import butter, iirnotch, sosfiltfilt, spectrogram, welch

REPO_ROOT = Path(__file__).resolve().parents[3]
PKG_ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = PKG_ROOT / "test" / "fixtures" / "scipy-reference.json"

HF_COMMIT = "0b20de3eec996544836cb4617ada4df570d94878"
HF_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/eeg-explorer/examples"
HF_FILES = {
    "rest_eyesclosed_64ch.edf": "f21db9e51e090b7708cdd9a3d8e130243eb48c835f66b9fd48a1aabf14adb4d4",
    "rest_healthy_32ch.bdf": "48e3dab5fae543e383d95e1eb590dc47c6322be1869a9de86f49fbd2652474c4",
}

BANDS = [
    ("delta", 1.0, 4.0),
    ("theta", 4.0, 8.0),
    ("alpha", 8.0, 13.0),
    ("beta", 13.0, 30.0),
    ("gamma", 30.0, 45.0),
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_file(path: Path, url: str, expected_sha: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and sha256_file(path) == expected_sha:
        return path
    urllib.request.urlretrieve(url, path)
    got = sha256_file(path)
    if got != expected_sha:
        raise RuntimeError(f"SHA-256 mismatch for {path.name}: {got} != {expected_sha}")
    return path


def read_edf_bdf_py(path: Path):
    raw = path.read_bytes()
    is_bdf = raw[0] == 0xFF and raw[1:8] == b"BIOSEMI"
    bps = 3 if is_bdf else 2
    n_rec = int(raw[236:244].decode("latin-1").strip())
    rec_dur = float(raw[244:252].decode("latin-1").strip())
    ns = int(raw[252:256].decode("latin-1").strip())
    hdr_bytes = 256 + ns * 256
    sh = raw[256:hdr_bytes]
    labels = [sh[i * 16 : (i + 1) * 16].decode("latin-1").strip() for i in range(ns)]
    off = ns * (16 + 80)
    phys_dims = [sh[off + i * 8 : off + (i + 1) * 8].decode("latin-1").strip() for i in range(ns)]
    off += ns * 8
    pmin = [float(sh[off + i * 8 : off + (i + 1) * 8].decode("latin-1").strip()) for i in range(ns)]
    off += ns * 8
    pmax = [float(sh[off + i * 8 : off + (i + 1) * 8].decode("latin-1").strip()) for i in range(ns)]
    off += ns * 8
    dmin = [int(sh[off + i * 8 : off + (i + 1) * 8].decode("latin-1").strip()) for i in range(ns)]
    off += ns * 8
    dmax = [int(sh[off + i * 8 : off + (i + 1) * 8].decode("latin-1").strip()) for i in range(ns)]
    off += ns * 8 + ns * 80
    nsamp = [int(sh[off + i * 8 : off + (i + 1) * 8].decode("latin-1").strip()) for i in range(ns)]
    rec_bytes = sum(nsamp) * bps
    payload = raw[hdr_bytes : hdr_bytes + n_rec * rec_bytes]

    signals = {}
    ch_off = 0
    for i in range(ns):
        n_s = nsamp[i]
        seg_len = n_s * bps
        vals = np.empty(n_rec * n_s, dtype=np.float64)
        gain = (pmax[i] - pmin[i]) / (dmax[i] - dmin[i])
        offset = pmin[i] - gain * dmin[i]
        for r in range(n_rec):
            seg = payload[r * rec_bytes + ch_off : r * rec_bytes + ch_off + seg_len]
            if is_bdf:
                b = np.frombuffer(seg, dtype=np.uint8).reshape(-1, 3)
                v = b[:, 0].astype(np.int32) | (b[:, 1].astype(np.int32) << 8) | (b[:, 2].astype(np.int32) << 16)
                v[v >= 0x800000] -= 0x1000000
            else:
                v = np.frombuffer(seg, dtype="<i2").astype(np.int32)
            vals[r * n_s : (r + 1) * n_s] = v * gain + offset
        signals[labels[i]] = vals
        ch_off += seg_len
    return {"fs": nsamp[0] / rec_dur, "labels": labels, "phys_dims": phys_dims, "signals": signals}


def perrin_g_py(cos_gamma: np.ndarray, m: int = 4, n_terms: int = 50) -> np.ndarray:
    x = np.clip(cos_gamma, -1.0, 1.0)
    p0 = np.ones_like(x)
    p1 = x.copy()
    acc = np.zeros_like(x)
    for n in range(1, n_terms + 1):
        if n == 1:
            pn = p1
        else:
            pn = ((2 * n - 1) * x * p1 - (n - 1) * p0) / n
            p0, p1 = p1, pn
        w = (2 * n + 1) / (4.0 * math.pi * ((n * (n + 1)) ** m))
        acc += w * pn
    return acc


def solve_perrin_py(coords: np.ndarray, values: np.ndarray, reg: float = 1e-8):
    k = coords.shape[0]
    cos_mat = coords @ coords.T
    g_mat = perrin_g_py(cos_mat)
    a = np.zeros((k + 1, k + 1), dtype=np.float64)
    a[:k, :k] = g_mat + reg * np.eye(k)
    a[:k, k] = 1.0
    a[k, :k] = 1.0
    rhs = np.zeros(k + 1, dtype=np.float64)
    rhs[:k] = values
    sol = np.linalg.solve(a, rhs)
    return float(sol[k]), sol[:k]


def eval_perrin_py(coords: np.ndarray, c0: float, coeffs: np.ndarray, queries: np.ndarray) -> np.ndarray:
    cos_q = queries @ coords.T
    g_q = perrin_g_py(cos_q)
    return c0 + g_q @ coeffs


def piecewise_band_metrics_py(freqs: np.ndarray, psd: np.ndarray):
    def interp_at(f: float) -> float:
        return float(np.interp(f, freqs, psd))

    def clip_segment(lo: float, hi: float):
        mid = (freqs > lo) & (freqs < hi)
        xs = np.concatenate([[lo], freqs[mid], [hi]])
        ys = np.concatenate([[interp_at(lo)], psd[mid], [interp_at(hi)]])
        return xs, ys

    def integrate(lo: float, hi: float) -> float:
        xs, ys = clip_segment(lo, hi)
        return float(np.trapezoid(ys, xs))

    def integrate_first_moment(lo: float, hi: float) -> float:
        xs, ys = clip_segment(lo, hi)
        f0, f1 = xs[:-1], xs[1:]
        p0, p1 = ys[:-1], ys[1:]
        return float(np.sum(((f1 - f0) / 6.0) * (p0 * (2.0 * f0 + f1) + p1 * (f0 + 2.0 * f1))))

    nyq = float(freqs[-1])
    total_hi = min(45.0, nyq)
    total_power = integrate(1.0, total_hi)
    band_abs = {b: integrate(lo, min(hi, nyq)) for b, lo, hi in BANDS}

    # Exact piecewise-linear IAF CoG on [8, 13] Hz
    alpha_area = band_abs["alpha"]
    iaf_cog = integrate_first_moment(8.0, 13.0) / alpha_area if alpha_area > 1e-12 else None

    # Interior-peak IAF with >= 1.25x prominence over band edges and log-parabolic refinement
    p8, p13 = interp_at(8.0), interp_at(13.0)
    edge_floor = max(p8, p13)
    best_k, best_val = -1, -1.0
    for k in range(1, len(freqs) - 1):
        if 8.0 < freqs[k] < 13.0 and psd[k] > psd[k - 1] and psd[k] >= psd[k + 1] and psd[k] > best_val:
            best_val = float(psd[k])
            best_k = k
    iaf_peak = None
    if best_k >= 0 and best_val >= 1.25 * edge_floor and best_val > 1e-12:
        yl = math.log(max(float(psd[best_k - 1]), 1e-30))
        yc = math.log(max(float(psd[best_k]), 1e-30))
        yr = math.log(max(float(psd[best_k + 1]), 1e-30))
        denom = yl - 2.0 * yc + yr
        delta = (0.5 * (yl - yr)) / denom if denom < -1e-12 else 0.0
        df = float(freqs[best_k] - freqs[best_k - 1])
        iaf_peak = max(8.0, min(13.0, float(freqs[best_k]) + max(-0.5, min(0.5, delta)) * df))

    # Exact piecewise-linear SEF95 inversion on [1, min(45, nyq)]
    xs, ys = clip_segment(1.0, total_hi)
    target = 0.95 * total_power
    cum = 0.0
    sef95 = total_hi
    for i in range(1, len(xs)):
        df = float(xs[i] - xs[i - 1])
        p0, p1 = float(ys[i - 1]), float(ys[i])
        seg_area = 0.5 * (p0 + p1) * df
        if cum + seg_area >= target:
            rem = max(0.0, target - cum)
            slope = (p1 - p0) / df
            disc = max(0.0, p0 * p0 + 2.0 * slope * rem)
            denom = p0 + math.sqrt(disc)
            dt = min(df, (2.0 * rem) / denom) if denom > 0 else 0.0
            sef95 = float(xs[i - 1]) + dt
            break
        cum += seg_area

    return {
        "total_power": total_power,
        "band_abs": band_abs,
        "iaf_peak": iaf_peak,
        "iaf_cog": iaf_cog,
        "sef95": sef95,
    }


def compute_synthetic_fixture_py() -> dict:
    fs = 500.0
    n = 3000
    t = np.arange(n, dtype=np.float64) / fs
    x = (
        20000.0
        + 12.0 * np.sin(2 * np.pi * 10.0 * t + 0.3)
        + 6.0 * np.sin(2 * np.pi * 22.0 * t - 0.7)
        + 3.0 * np.sin(2 * np.pi * 2.5 * t + 1.1)
        + 40.0 * np.sin(2 * np.pi * 50.0 * t)
        + 15.0 * np.sin(2 * np.pi * 100.0 * t)
    )
    sos = butter(4, [0.5, 70.0], btype="bandpass", fs=fs, output="sos")
    bn, an = iirnotch(50.0, 30.0, fs=fs)
    sos = np.vstack([sos, [[bn[0], bn[1], bn[2], 1.0, an[1], an[2]]]])
    padlen = 1500
    y_filt = sosfiltfilt(sos, x, padlen=padlen)
    sample_indices = [0, 50, 500, 1500, 2500, 2999]

    x_short = 500.0 + np.sin(np.arange(13, dtype=np.float64) * 0.4)
    sos_lp3 = butter(3, 25.0, btype="lowpass", fs=fs, output="sos")
    y_short = sosfiltfilt(sos_lp3, x_short)

    f_w, p_w = welch(y_filt, fs=fs, window="hann", nperseg=1000, noverlap=500, detrend="constant", scaling="density")
    w_bins = [0, 5, 20, 44, 100, 140, 200]

    f_s, t_s, sxx = spectrogram(y_filt, fs=fs, window="hann", nperseg=500, noverlap=250, detrend="constant", scaling="density", mode="psd")
    idx_10 = int(np.argmin(np.abs(f_s - 10.0)))

    # Fetch canonical BioSemi-10-10 coordinates from JS montage table for exact site geometry
    site_names = ["Fp1", "Fp2", "F3", "F4", "C3", "C4", "O1", "O2"]
    values = np.array([15.0, 18.0, 22.0, 25.0, 35.0, 38.0, 78.0, 82.0], dtype=np.float64)
    coord_script = f"""
import {{ getElectrodeCoords }} from '{(PKG_ROOT / "src/montage.js").as_posix()}';
console.log(JSON.stringify({json.dumps(site_names)}.map((n) => {{ const c = getElectrodeCoords(n); return [c.x, c.y, c.z]; }})));
"""
    coords = np.array(json.loads(subprocess.check_output(["node", "--input-type=module", "-e", coord_script], cwd=str(REPO_ROOT), text=True)), dtype=np.float64)
    queries = np.array([
        [0.0, 0.0, 1.0],
        [0.0, -0.7193398003386511, 0.6946583704589973],
        [0.0, -0.9993908270190958, -0.034899496702500955],
    ], dtype=np.float64)
    c0_reg, coef_reg = solve_perrin_py(coords, values, reg=1e-8)
    q_reg = eval_perrin_py(coords, c0_reg, coef_reg, queries)
    c0_ex, coef_ex = solve_perrin_py(coords, values, reg=0.0)
    q_ex = eval_perrin_py(coords, c0_ex, coef_ex, queries)

    return {
        "fs": fs,
        "n": n,
        "padlen": padlen,
        "yFiltSampleIndices": sample_indices,
        "yFiltSamples": [float(y_filt[i]) for i in sample_indices],
        "yFiltL2": float(np.linalg.norm(y_filt)),
        "shortOrder3Lp": {"x": [float(v) for v in x_short], "y": [float(v) for v in y_short]},
        "welch": {
            "nperseg": 1000,
            "noverlap": 500,
            "bins": w_bins,
            "freqs": [float(f_w[i]) for i in w_bins],
            "psd": [float(p_w[i]) for i in w_bins],
        },
        "spectrogram": {
            "nperseg": 500,
            "noverlap": 250,
            "times": [float(v) for v in t_s],
            "bin10Hz": [float(v) for v in sxx[idx_10]],
        },
        "perrin": {
            "siteNames": site_names,
            "values": [float(v) for v in values],
            "reg1e8": {
                "c0": c0_reg,
                "coeffs": [float(v) for v in coef_reg],
                "queries": queries.tolist(),
                "queryVals": [float(v) for v in q_reg],
            },
            "exact0": {
                "c0": c0_ex,
                "coeffs": [float(v) for v in coef_ex],
                "queries": queries.tolist(),
                "queryVals": [float(v) for v in q_ex],
            },
        },
    }


def run_js_analysis(file_path: Path, opts: dict) -> tuple[dict, float]:
    t0 = time.perf_counter()
    script = f"""
import fs from 'node:fs';
import {{ analyzeEegRecording }} from '{(PKG_ROOT / "src/index.js").as_posix()}';
const buf = fs.readFileSync({json.dumps(str(file_path))});
const res = analyzeEegRecording(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {json.dumps(opts)});
console.log(JSON.stringify({{
  recording: res.recording,
  preprocessing: res.preprocessing,
  summary: res.summary,
  warnings: res.warnings,
  freqsHz: Array.from(res.freqsHz),
  topomapAlpha: res.topomaps?.alpha ? {{
    gridSize: res.topomaps.alpha.gridSize,
    values: Array.from(res.topomaps.alpha.grid, (v) => (Number.isNaN(v) ? null : v)),
  }} : null,
  channels: res.channels.map((c) => ({{
    label: c.label,
    canonicalName: c.canonicalName,
    coords: c.coords,
    qc: c.qc,
    metrics: c.metrics,
    psd: Array.from(c.psd),
  }})),
}}));
"""
    out = subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True)
    return json.loads(out), time.perf_counter() - t0


def build_scipy_cascade(fs: float, hp: float, lp: float, notch: float) -> np.ndarray:
    sos = butter(4, [hp, lp], btype="bandpass", fs=fs, output="sos")
    if notch > 0:
        max_f = min(0.95 * 0.5 * fs, lp * 1.25)
        for h in range(1, 6):
            f = notch * h
            if f >= max_f:
                break
            bn, an = iirnotch(f, 30.0, fs=fs)
            sos = np.vstack([sos, [[bn[0], bn[1], bn[2], 1.0, an[1], an[2]]]])
    return sos


def verify_suite_1(write_fixture: bool = False) -> None:
    print("=== Suite 1: Live SciPy synthetic reference + offline fixture + JS package tests ===")
    computed = compute_synthetic_fixture_py()
    if write_fixture:
        FIXTURE_PATH.write_text(json.dumps(computed, indent=2) + "\n")
        print(f"Wrote {FIXTURE_PATH}")
    else:
        committed = json.loads(FIXTURE_PATH.read_text())
        assert abs(computed["yFiltL2"] - committed["yFiltL2"]) < 1e-10
        assert np.allclose(computed["yFiltSamples"], committed["yFiltSamples"], rtol=1e-11, atol=1e-11)
        assert np.allclose(computed["shortOrder3Lp"]["y"], committed["shortOrder3Lp"]["y"], rtol=1e-11, atol=1e-11)
        assert np.allclose(computed["welch"]["psd"], committed["welch"]["psd"], rtol=1e-11, atol=1e-11)
        assert np.allclose(computed["spectrogram"]["bin10Hz"], committed["spectrogram"]["bin10Hz"], rtol=1e-11, atol=1e-11)
        assert np.allclose(computed["perrin"]["reg1e8"]["queryVals"], committed["perrin"]["reg1e8"]["queryVals"], rtol=1e-11, atol=1e-11)
        assert np.allclose(computed["perrin"]["exact0"]["queryVals"], committed["perrin"]["exact0"]["queryVals"], rtol=1e-11, atol=1e-11)
        print("  Live SciPy recomputation matches committed scipy-reference.json to < 1e-11.")
    subprocess.check_call(["pnpm", "--filter", "@neurodesk/eeg-explorer", "test"], cwd=str(REPO_ROOT))


def suite_real_recording(name: str, path: Path, opts: dict, expected_eeg_count: int, check_labels: list[str]) -> None:
    print(f"\n=== {name} ===")
    js, dt = run_js_analysis(path, opts)
    rec = js["recording"]
    pre = js["preprocessing"]
    summ = js["summary"]
    print(
        f"JS Node runtime: {dt:.2f}s | format={rec['format']} | fs={rec['sampleRateHz']} Hz | "
        f"dur={rec['windowDurationSec']:.1f}s | eeg={rec['eegChannelCount']} (good={rec['goodChannelCount']}, "
        f"bad={rec['badChannelCount']}, mapped1010={rec['mapped1010Count']}, nonEeg={rec['nonEegChannelCount']})"
    )
    print(
        f"  Medians: RMS={summ['rmsMedianUv']:.2f} uV | "
        f"delta={summ['bands']['delta']['relMedianPct']:.2f}% | "
        f"theta={summ['bands']['theta']['relMedianPct']:.2f}% | "
        f"alpha={summ['bands']['alpha']['relMedianPct']:.2f}% | "
        f"beta={summ['bands']['beta']['relMedianPct']:.2f}% | "
        f"gamma={summ['bands']['gamma']['relMedianPct']:.2f}% | "
        f"IAF_peak={summ['iafPeakMedianHz']} Hz (n={summ['iafPeakChannelCount']})"
    )

    # Independent Python channel selection (exclude EXG* and Status/Boolean channels — do NOT trust JS pool)
    py = read_edf_bdf_py(path)
    py_eeg_labels = [
        lbl for lbl, dim in zip(py["labels"], py["phys_dims"])
        if not lbl.upper().startswith(("EXG", "STATUS")) and dim.lower() != "boolean"
    ]
    assert len(py_eeg_labels) == expected_eeg_count, f"Expected {expected_eeg_count} EEG ch, got {len(py_eeg_labels)}"
    js_eeg_labels = [c["label"] for c in js["channels"]]
    assert js_eeg_labels == py_eeg_labels, "JS EEG channel selection diverged from independent Python selection"
    assert pre["referenceChannelsUsed"] == py_eeg_labels, "JS CAR pool diverged from expected all-good scalp pool"

    fs = py["fs"]
    sos = build_scipy_cascade(fs, opts["highpassHz"], opts["lowpassHz"], opts["notchHz"])
    padlen = pre["filterPadlen"]
    filt_map = {lbl: sosfiltfilt(sos, py["signals"][lbl], padlen=padlen) for lbl in py_eeg_labels}

    if opts["reference"] == "car":
        mean_sig = np.mean([filt_map[lbl] for lbl in py_eeg_labels], axis=0)
        ref_map = {lbl: filt_map[lbl] - mean_sig for lbl in py_eeg_labels}
    else:
        ref_map = filt_map

    nperseg = pre["welch"]["nperseg"]
    noverlap = pre["welch"]["noverlap"]

    max_psd_l2_rel = 0.0
    max_band_abs_rel = 0.0
    max_cog_err = 0.0
    max_sef_err = 0.0
    max_iaf_peak_err = 0.0
    py_alpha_rel = []

    for ch in js["channels"]:
        lbl = ch["label"]
        f_py, p_py = welch(ref_map[lbl], fs=fs, window="hann", nperseg=nperseg, noverlap=noverlap, detrend="constant", scaling="density")
        p_js = np.array(ch["psd"], dtype=np.float64)
        l2_rel = float(np.linalg.norm(p_js - p_py) / max(1e-12, np.linalg.norm(p_py)))
        max_psd_l2_rel = max(max_psd_l2_rel, l2_rel)

        m_py = piecewise_band_metrics_py(f_py, p_py)
        for bname, _, _ in BANDS:
            bp_py = m_py["band_abs"][bname]
            bp_js = ch["metrics"]["bands"][bname]["absUv2"]
            max_band_abs_rel = max(max_band_abs_rel, abs(bp_js - bp_py) / max(1e-12, bp_py))

        py_alpha_rel.append(100.0 * m_py["band_abs"]["alpha"] / m_py["total_power"])

        assert (ch["metrics"]["iafCogHz"] is None) == (m_py["iaf_cog"] is None)
        if m_py["iaf_cog"] is not None:
            max_cog_err = max(max_cog_err, abs(ch["metrics"]["iafCogHz"] - m_py["iaf_cog"]))
        assert (ch["metrics"]["iafPeakHz"] is None) == (m_py["iaf_peak"] is None)
        if m_py["iaf_peak"] is not None:
            max_iaf_peak_err = max(max_iaf_peak_err, abs(ch["metrics"]["iafPeakHz"] - m_py["iaf_peak"]))
        max_sef_err = max(max_sef_err, abs(ch["metrics"]["sef95Hz"] - m_py["sef95"]))

    # Independent Perrin (1989) spherical spline topomap verification on alpha relative power
    coords = np.array([[c["coords"]["x"], c["coords"]["y"], c["coords"]["z"]] for c in js["channels"]], dtype=np.float64)
    c0_py, coef_py = solve_perrin_py(coords, np.array(py_alpha_rel, dtype=np.float64), reg=1e-8)
    topo_js = js["topomapAlpha"]
    assert topo_js is not None
    g = topo_js["gridSize"]
    max_theta = math.radians(120.0)
    queries = []
    q_indices = []
    for row in range(g):
        v = 1.0 - (2.0 * (row + 0.5)) / g
        for col in range(g):
            u = (2.0 * (col + 0.5)) / g - 1.0
            r = math.hypot(u, v)
            if r <= 1.0:
                polar = r * max_theta
                if r < 1e-12:
                    queries.append([0.0, 0.0, 1.0])
                else:
                    sin_p = math.sin(polar)
                    queries.append([(sin_p * u) / r, (sin_p * v) / r, math.cos(polar)])
                q_indices.append(row * g + col)
    py_grid_vals = np.clip(eval_perrin_py(coords, c0_py, coef_py, np.array(queries)), 0.0, 100.0)
    js_grid_vals = np.array([topo_js["values"][idx] for idx in q_indices], dtype=np.float64)
    max_topo_err = float(np.max(np.abs(js_grid_vals - py_grid_vals)))

    print(
        f"  JS vs SciPy across all {len(py_eeg_labels)} EEG channels: "
        f"Welch L2={max_psd_l2_rel:.2e}, band={max_band_abs_rel:.2e}, "
        f"IAF_peak={max_iaf_peak_err:.2e} Hz, CoG={max_cog_err:.2e} Hz, "
        f"SEF95={max_sef_err:.2e} Hz, Perrin_alpha={max_topo_err:.2e}%"
    )
    assert max_psd_l2_rel < 1e-8
    assert max_band_abs_rel < 1e-8
    assert max_iaf_peak_err < 1e-8
    assert max_cog_err < 1e-8
    assert max_sef_err < 1e-8
    assert max_topo_err < 1e-4  # Float32 grid storage precision at ~100% (~7.6e-6 ULP)

    for lbl in check_labels:
        ch = next(c for c in js["channels"] if c["label"] == lbl)
        print(
            f"  Channel {lbl}: RMS={ch['qc']['rmsUv']:.2f} uV, status={ch['qc']['status']}, "
            f"alpha_rel={ch['metrics']['bands']['alpha']['relPct']:.2f}%, "
            f"IAF_peak={ch['metrics']['iafPeakHz']}, CoG={ch['metrics']['iafCogHz']:.2f} Hz"
        )


def main() -> int:
    write_fixture = "--write-fixture" in sys.argv[1:]
    verify_suite_1(write_fixture=write_fixture)

    cache = Path(tempfile.gettempdir()) / "eeg-explorer-cache"
    paths = {k: ensure_file(cache / k, f"{HF_BASE}/{k}", sha) for k, sha in HF_FILES.items()}

    suite_real_recording(
        "Suite 2: Real CC0 64-ch 1024 Hz Eyes-Closed EDF (OpenNeuro ds003775@1.2.1)",
        paths["rest_eyesclosed_64ch.edf"],
        {"reference": "car", "highpassHz": 0.5, "lowpassHz": 70, "notchHz": 50},
        64,
        ["O1", "Oz", "O2", "Fz", "F7", "FT7"],
    )
    suite_real_recording(
        "Suite 3: Real CC0 41-ch 512 Hz 24-bit Resting-State BDF (OpenNeuro ds002778@1.0.5)",
        paths["rest_healthy_32ch.bdf"],
        {"reference": "car", "highpassHz": 0.5, "lowpassHz": 70, "notchHz": 60},
        32,
        ["O1", "Oz", "O2", "Fp1", "Cz"],
    )
    print("\nALL EEG EXPLORER REFERENCE VERIFICATION CHECKS PASSED.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
