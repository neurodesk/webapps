#!/usr/bin/env python3
"""
Live 4-gate container oracle verification for @neurodesk/fnirs-explorer.

Compares pure-JS @neurodesk/fnirs-explorer (running via Node.js with h5wasm ESM)
against pinned MNE-Python v1.9.0, SciPy v1.15.2, and wavelength-matched Scholkmann
short-channel regression (matching mne-nirs PR #745 / commit 65bd6e8) inside the
pinned python@sha256:5b5fe805... Docker container.

Usage:
  python3 packages/fnirs-explorer/validation/verify_reference.py
  python3 packages/fnirs-explorer/validation/verify_reference.py --write-fixture
"""
import hashlib
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
TMP_BASE = Path(os.environ["TMPDIR"]) if os.environ.get("TMPDIR") else (REPO_ROOT / ".tmp")
TMP_DIR = TMP_BASE / "fnirs-probe"
TMP_DIR.mkdir(parents=True, exist_ok=True)

PYTHON_IMAGE = "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"

DATASETS = {
    "motor": {
        "filename": "ds005963_sub-01_ses-right3s_task-FRESHMOTOR_nirs.snirf",
        "url": "https://s3.amazonaws.com/openneuro.org/ds005963/sub-01/ses-right3s/nirs/sub-01_ses-right3s_task-FRESHMOTOR_nirs.snirf?versionId=_DAnqDM_YSeak2T1jmI5yOnAy2TxkCXR",
        "sha256": "ed42587675b765f83cc0966c7c2c4e44efb1dfd16992e55a050ca65fd98a9abb",
    },
    "audio": {
        "filename": "ds005964_sub-04_ses-01_task-FRESHAUDIO_nirs.snirf",
        "url": "https://s3.amazonaws.com/openneuro.org/ds005964/sub-04/ses-01/nirs/sub-04_ses-01_task-FRESHAUDIO_nirs.snirf?versionId=vV7bc9k7p2rHm3XVFhNYVBKX32JNNuL4",
        "sha256": "71c60ca6618ea5a5e1249a1b2d76633e542fa7c486a8413fe474fd094aca6aa2",
    },
    "motion": {
        "filename": "ds005929_sub-6016_ses-1_task-MA_run-01_nirs.snirf",
        "url": "https://s3.amazonaws.com/openneuro.org/ds005929/sub-6016/ses-1/nirs/sub-6016_ses-1_task-MA_run-01_nirs.snirf?versionId=hCYTe7CPevTCJFVaTqiwRWusVG0A5fUX",
        "sha256": "4bf723e1a0c290338e913a7bbf19cc1c91bb711f9b237f33aae934a4968086d0",
    },
}


def ensure_datasets():
    paths = {}
    for key, spec in DATASETS.items():
        dst = TMP_DIR / spec["filename"]
        if not dst.exists():
            print(f"Downloading {key} ({spec['filename']})...")
            urllib.request.urlretrieve(spec["url"], dst)
        got = hashlib.sha256(dst.read_bytes()).hexdigest()
        if got != spec["sha256"]:
            raise RuntimeError(f"SHA-256 mismatch for {key}: got {got}, expected {spec['sha256']}")
        paths[key] = dst
    return paths


CONTAINER_ORACLE_SCRIPT = r"""
import json, os, sys
import h5py
import numpy as np
import scipy.signal as sig
import mne
import mne.preprocessing.nirs._tddr as tddr_mod
import mne.preprocessing.nirs._beer_lambert_law as bll_mod

def wavelength_matched_scr(raw_od, max_dist_m=0.015, good_mask=None):
    out = raw_od.copy()
    dists = mne.preprocessing.nirs.source_detector_distances(out.info)
    picks_od = mne.pick_types(out.info, fnirs="fnirs_od")
    picks_short = [int(p) for p in picks_od if dists[p] < max_dist_m]
    picks_long = [int(p) for p in picks_od if dists[p] >= max_dist_m]
    for pk in picks_long:
        wl = out.info["chs"][pk]["loc"][9]
        cands = [s for s in picks_short if out.info["chs"][s]["loc"][9] == wl and np.dot(out._data[s], out._data[s]) > 0]
        if good_mask is not None:
            good_cands = [s for s in cands if good_mask[s]]
            if good_cands:
                cands = good_cands
        if not cands:
            continue
        sh = cands[int(np.argmin([np.linalg.norm(out.info["chs"][pk]["loc"][:3] - out.info["chs"][s]["loc"][:3]) for s in cands]))]
        a_s = out._data[sh]
        a_l = out._data[pk]
        alpha = float(np.dot(a_s, a_l) / np.dot(a_s, a_s))
        out._data[pk] = a_l - alpha * a_s
    return out

def run_fresh_oracle(snirf_path, out_npz, require_good_short=True):
    raw = mne.io.read_raw_snirf(snirf_path, preload=True, verbose="ERROR")
    sfreq = float(raw.info["sfreq"])
    dists = mne.preprocessing.nirs.source_detector_distances(raw.info)
    raw_od = mne.preprocessing.nirs.optical_density(raw, verbose="ERROR")

    # Butter4 SCI (0.7-1.5 Hz)
    sos_sci = sig.butter(4, [0.7, 1.5], btype="bandpass", fs=sfreq, output="sos")
    od_arr = raw_od.get_data()
    od_card = sig.sosfiltfilt(sos_sci, od_arr, axis=-1)
    n_ch = od_arr.shape[0]
    sci_but = np.zeros(n_ch)
    for i in range(0, n_ch, 2):
        r = float(np.corrcoef(od_card[i], od_card[i + 1])[0, 1])
        if not np.isfinite(r): r = 0.0
        sci_but[i] = sci_but[i + 1] = r

    # Live MNE FIR SCI (recorded separately for concordance reporting)
    sci_mne_fir = mne.preprocessing.nirs.scalp_coupling_index(raw_od, verbose="ERROR")

    # MNE TDDR
    raw_tddr = mne.preprocessing.nirs.temporal_derivative_distribution_repair(raw_od.copy(), verbose="ERROR")

    # Wavelength-matched SCR (matching mne-nirs PR #745 when good_mask=None, or preferring good SCI when True)
    good_mask = (sci_but >= 0.7) if require_good_short else None
    raw_scr = wavelength_matched_scr(raw_tddr, max_dist_m=0.015, good_mask=good_mask)

    # MNE Beer-Lambert Law (ppf=6.0), scaled to uM (* 1e6)
    raw_haemo = mne.preprocessing.nirs.beer_lambert_law(raw_scr, ppf=6.0)
    haemo_unfilt_uM = raw_haemo.get_data() * 1e6

    # SciPy Butter4 bandpass (0.01-0.20 Hz)
    sos_bp = sig.butter(4, [0.01, 0.20], btype="bandpass", fs=sfreq, output="sos")
    raw_haemo_f = raw_haemo.copy()
    raw_haemo_f._data = sig.sosfiltfilt(sos_bp, raw_haemo.get_data(), axis=-1)
    haemo_filt_uM = raw_haemo_f.get_data() * 1e6

    # MNE Epochs on identical filtered hemoglobin traces
    ev, eid = mne.events_from_annotations(raw_haemo_f, verbose="ERROR")
    ep = mne.Epochs(raw_haemo_f, ev, event_id=eid, tmin=-2.0, tmax=15.0, baseline=(-2.0, 0.0), preload=True, verbose="ERROR")
    hrf_out = {}
    for cond in eid:
        av = ep[cond].average()
        hrf_out[str(cond)] = {
            "n_trials": int(len(ep[cond])),
            "times": av.times.tolist(),
            "data_uM": (av.data * 1e6).tolist(),
        }

    np.savez(
        out_npz,
        ch_names=np.array(raw.ch_names),
        dists=dists,
        od=od_arr,
        tddr=raw_tddr.get_data(),
        scr=raw_scr.get_data(),
        haemo_unfilt_uM=haemo_unfilt_uM,
        haemo_filt_uM=haemo_filt_uM,
        sci_but=sci_but,
        sci_mne_fir=sci_mne_fir,
        sfreq=np.array([sfreq]),
    )
    return {
        "sfreq": sfreq,
        "n_pairs": n_ch // 2,
        "sci_but_pairs": sci_but[::2].tolist(),
        "sci_mne_fir_pairs": sci_mne_fir[::2].tolist(),
        "hrf": hrf_out,
        "pair_ids": [raw.ch_names[i].rsplit(" ", 1)[0] for i in range(0, n_ch, 2)],
    }

def build_synthetic_chunked_snirf(path):
    # Build a synthetic chunked+gzip+shuffle SNIRF with known +1.50 uM HbO / -0.50 uM HbR response.
    fs = 10.0
    n = 1200  # 120 s
    t = np.arange(n, dtype=np.float64) / fs
    onsets = np.array([20.0, 50.0, 80.0], dtype=np.float64)

    # Canonical smooth hemodynamic pulse (gamma-like) with exact peak +1.50 uM HbO, -0.50 uM HbR
    def pulse(t_rel):
        u = np.maximum(0.0, t_rel)
        g = (u / 5.0) ** 4 * np.exp(-4.0 * (u / 5.0 - 1.0))
        g[t_rel < 0] = 0.0
        return g

    hrf_basis = np.zeros(n)
    for on in onsets:
        hrf_basis += pulse(t - on)

    # Known systemic oscillation (0.12 Hz) present in short channel and coupled into long channel
    sys_od_760 = 0.015 * np.sin(2 * np.pi * 0.12 * t)
    sys_od_850 = 0.025 * np.sin(2 * np.pi * 0.12 * t + 0.1)
    # Cardiac oscillation (1.1 Hz) for high SCI
    card_760 = 0.004 * np.sin(2 * np.pi * 1.1 * t)
    card_850 = 0.006 * np.sin(2 * np.pi * 1.1 * t)

    # Forward Beer-Lambert for d = 0.030 m, ppf = 6.0, wavelengths [760, 850]
    abs_coef = bll_mod._load_absorption([760.0, 850.0])  # shape (2, 2)
    EL = abs_coef * 0.030 * 6.0
    hbo_true_uM = 1.50 * hrf_basis
    hbr_true_uM = -0.50 * hrf_basis
    # OD = EL @ [HbO, HbR]_M * 1e3 = EL @ [HbO, HbR]_uM * 1e-3
    od_neural = (EL @ np.vstack([hbo_true_uM, hbr_true_uM])) * 1e-3

    # Long pair = neural + 0.8 * systemic + cardiac; plus a sharp step/spike motion artifact on clean copy vs artifact copy
    od_l760_clean = od_neural[0] + 0.8 * sys_od_760 + card_760
    od_l850_clean = od_neural[1] + 0.8 * sys_od_850 + card_850
    od_s760 = sys_od_760 + card_760
    od_s850 = sys_od_850 + card_850

    # Inject a 0.25 OD baseline step at t = 65 s on channel pair 2 (motion test)
    step = np.where(t >= 65.0, 0.25, 0.0)
    od_l760_mot = od_l760_clean + step
    od_l850_mot = od_l850_clean + step

    I0 = 1000.0
    data = np.column_stack([
        I0 * np.exp(-od_s760),
        I0 * np.exp(-od_s850),
        I0 * np.exp(-od_l760_clean),
        I0 * np.exp(-od_l850_clean),
        I0 * np.exp(-od_l760_mot),
        I0 * np.exp(-od_l850_mot),
    ]).astype(np.float64)

    with h5py.File(path, "w") as f:
        f.create_dataset("formatVersion", data=np.bytes_("1.1"))
        nirs = f.create_group("nirs")
        meta = nirs.create_group("metaDataTags")
        meta.create_dataset("SubjectID", data=np.bytes_("synthetic"))
        meta.create_dataset("MeasurementDate", data=np.bytes_("2026-01-01"))
        meta.create_dataset("MeasurementTime", data=np.bytes_("00:00:00Z"))
        meta.create_dataset("LengthUnit", data=np.bytes_("m"))
        meta.create_dataset("TimeUnit", data=np.bytes_("s"))
        meta.create_dataset("FrequencyUnit", data=np.bytes_("Hz"))
        d1 = nirs.create_group("data1")
        # Chunked + shuffle + gzip HDF5 dataset!
        d1.create_dataset("dataTimeSeries", data=data, chunks=(200, 6), compression="gzip", compression_opts=4, shuffle=True)
        d1.create_dataset("time", data=t)
        # 3 pairs: S1-D1 (short 8 mm), S1-D2 (long 30 mm clean), S1-D3 (long 30 mm + motion step)
        specs = [(1, 1, 1), (1, 1, 2), (1, 2, 1), (1, 2, 2), (1, 3, 1), (1, 3, 2)]
        for idx, (si, di, wi) in enumerate(specs, start=1):
            ml = d1.create_group(f"measurementList{idx}")
            ml.create_dataset("sourceIndex", data=np.int64(si))
            ml.create_dataset("detectorIndex", data=np.int64(di))
            ml.create_dataset("wavelengthIndex", data=np.int64(wi))
            ml.create_dataset("dataType", data=np.int64(1))
            ml.create_dataset("dataTypeIndex", data=np.int64(1))
        pr = nirs.create_group("probe")
        pr.create_dataset("wavelengths", data=np.array([760.0, 850.0]))
        pr.create_dataset("sourceLabels", data=np.array(["S1"], dtype="S"))
        pr.create_dataset("detectorLabels", data=np.array(["D1", "D2", "D3"], dtype="S"))
        pr.create_dataset("sourcePos3D", data=np.array([[0.0, 0.0, 0.10]]))
        pr.create_dataset("detectorPos3D", data=np.array([
            [0.008, 0.0, 0.10],   # 8 mm short
            [0.030, 0.0, 0.10],   # 30 mm long clean
            [-0.030, 0.0, 0.10],  # 30 mm long + motion
        ]))
        pr.create_dataset("landmarkLabels", data=np.array(["LPA", "NASION", "RPA"], dtype="S"))
        pr.create_dataset("landmarkPos3D", data=np.array([[-0.08, 0.0, 0.0], [0.0, 0.11, 0.0], [0.08, 0.0, 0.0]]))
        st = nirs.create_group("stim1")
        st.create_dataset("name", data=np.bytes_("task"))
        st.create_dataset("data", data=np.column_stack([onsets, np.full(3, 5.0), np.ones(3)]))

    # Compute exact noiseless inverse MBLL check via MNE
    raw = mne.io.read_raw_snirf(path, preload=True, verbose="ERROR")
    raw_od = mne.preprocessing.nirs.optical_density(raw, verbose="ERROR")
    raw_haemo = mne.preprocessing.nirs.beer_lambert_law(raw_od, ppf=6.0)
    return {
        "n_samples": n,
        "sfreq": fs,
        "clean_peak_hbo_true": float(np.max(hbo_true_uM)),
        "clean_min_hbr_true": float(np.min(hbr_true_uM)),
        "mne_direct_mbll_ch1_hbo": (raw_haemo.get_data()[2] * 1e6).tolist()[:20],
    }

out = {}
out["motor_good_short"] = run_fresh_oracle("/data/ds005963_sub-01_ses-right3s_task-FRESHMOTOR_nirs.snirf", "/data/oracle_motor_good.npz", require_good_short=True)
out["motor_all_short"] = run_fresh_oracle("/data/ds005963_sub-01_ses-right3s_task-FRESHMOTOR_nirs.snirf", "/data/oracle_motor_all.npz", require_good_short=False)
out["audio_good_short"] = run_fresh_oracle("/data/ds005964_sub-04_ses-01_task-FRESHAUDIO_nirs.snirf", "/data/oracle_audio_good.npz", require_good_short=True)
out["audio_all_short"] = run_fresh_oracle("/data/ds005964_sub-04_ses-01_task-FRESHAUDIO_nirs.snirf", "/data/oracle_audio_all.npz", require_good_short=False)

# Gate 3: Motion-Yucel2014 via h5py + MNE private _TDDR directly (MNE 1.9 read_raw_snirf crashes on missing landmarkLabels)
with h5py.File("/data/ds005929_sub-6016_ses-1_task-MA_run-01_nirs.snirf", "r") as f:
    ts = f["nirs/data1/dataTimeSeries"][:].astype(np.float64)
    t_vec = f["nirs/data1/time"][:].astype(np.float64)
    sfreq_m = float((len(t_vec) - 1) / (t_vec[-1] - t_vec[0]))
    # Compute OD matching MNE optical_density
    x = ts.T.copy()
    if np.any(x <= 0):
        x = np.abs(x)
        min_ = np.inf
        for row in x:
            m = float(row.min())
            if m > 0 and m < min_: min_ = m
        x = np.maximum(x, min_)
    od_m = -np.log(x / x.mean(axis=1, keepdims=True))
    tddr_m = np.vstack([tddr_mod._TDDR(od_m[i], sfreq_m) for i in range(od_m.shape[0])])
    np.savez("/data/oracle_motion.npz", od=od_m, tddr=tddr_m, sfreq=np.array([sfreq_m]))
    out["motion"] = {"n_samples": int(ts.shape[0]), "n_meas": int(ts.shape[1]), "sfreq": sfreq_m, "max_delta_od": float(np.max(np.abs(tddr_m - od_m)))}

# Gate 4: Synthetic chunked+gzip+shuffle SNIRF
out["synthetic"] = build_synthetic_chunked_snirf("/data/synthetic_chunked.snirf")

# Exact slice-level oracles on 400-sample CC0 S13_D18 excerpt for offline unit tests (TDDR, SCI, MBLL, Bandpass)
om_good_slice = np.load("/data/oracle_motor_good.npz")
p_s13 = out["motor_good_short"]["pair_ids"].index("S13_D18")
sfreq_s13 = float(out["motor_good_short"]["sfreq"])
sl_od760 = om_good_slice["od"][2 * p_s13, :400]
sl_od850 = om_good_slice["od"][2 * p_s13 + 1, :400]
sl_tddr760 = tddr_mod._TDDR(sl_od760[:200].copy(), sfreq_s13)
sl_tddr850 = tddr_mod._TDDR(sl_od850[:200].copy(), sfreq_s13)
sos_sci_sl = sig.butter(4, [0.7, 1.5], btype="bandpass", fs=sfreq_s13, output="sos")
f1_sl = sig.sosfiltfilt(sos_sci_sl, sl_od760)
f2_sl = sig.sosfiltfilt(sos_sci_sl, sl_od850)
sci_sl = float(np.corrcoef(f1_sl, f2_sl)[0, 1])
sos_bp_sl = sig.butter(4, [0.01, 0.20], btype="bandpass", fs=sfreq_s13, output="sos")
sl_hbo_unfilt = om_good_slice["haemo_unfilt_uM"][2 * p_s13, :400]
sl_hbr_unfilt = om_good_slice["haemo_unfilt_uM"][2 * p_s13 + 1, :400]
sl_hbo_bp = sig.sosfiltfilt(sos_bp_sl, sl_hbo_unfilt)
sl_hbr_bp = sig.sosfiltfilt(sos_bp_sl, sl_hbr_unfilt)
out["slice_oracle"] = {
    "pair_id": "S13_D18",
    "sfreq": sfreq_s13,
    "distanceM": float(om_good_slice["dists"][2 * p_s13]),
    "wavelengthsNm": [760.0, 850.0],
    "od760_400": sl_od760.tolist(),
    "od850_400": sl_od850.tolist(),
    "mne_tddr_slice200_760": sl_tddr760.tolist(),
    "mne_tddr_slice200_850": sl_tddr850.tolist(),
    "scipy_sci_slice400": sci_sl,
    "od_post_scr_200_760": om_good_slice["scr"][2 * p_s13, :200].tolist(),
    "od_post_scr_200_850": om_good_slice["scr"][2 * p_s13 + 1, :200].tolist(),
    "mne_haemo_hbo_200_uM": sl_hbo_unfilt[:200].tolist(),
    "mne_haemo_hbr_200_uM": sl_hbr_unfilt[:200].tolist(),
    "mne_haemo_hbo_400_uM": sl_hbo_unfilt.tolist(),
    "mne_haemo_hbr_400_uM": sl_hbr_unfilt.tolist(),
    "scipy_bp_hbo_400_uM": sl_hbo_bp.tolist(),
    "scipy_bp_hbr_400_uM": sl_hbr_bp.tolist(),
}

with open("/data/oracle_summary.json", "w") as fp:
    json.dump(out, fp)
print("Oracle container run complete.")
"""

JS_RUNNER_SCRIPT = r"""
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const tmpDir = process.argv[2];
const pkgIndex = process.argv[3];
const { analyzeFnirs } = await import(pathToFileURL(pkgIndex).href);

async function runOne(file, opts) {
  const bytes = new Uint8Array(readFileSync(file));
  const t0 = performance.now();
  const res = await analyzeFnirs(bytes, opts);
  const elapsedMs = performance.now() - t0;
  return { res, elapsedMs };
}

function packArray2D(arr2d, path) {
  const rows = arr2d.length;
  const cols = rows ? arr2d[0].length : 0;
  const flat = new Float64Array(rows * cols);
  for (let r = 0; r < rows; r += 1) flat.set(arr2d[r], r * cols);
  writeFileSync(path, Buffer.from(flat.buffer));
  return [rows, cols];
}

function flattenPairs(pairs) {
  const out = [];
  for (const p of pairs) {
    out.push(p[0], p[1]);
  }
  return out;
}

function flattenHaemo(haemo) {
  const out = [];
  for (let i = 0; i < haemo.hbo.length; i += 1) {
    out.push(haemo.hbo[i], haemo.hbr[i]);
  }
  return out;
}

const report = {};

for (const [tag, fn, opts] of [
  ["motor_good", "ds005963_sub-01_ses-right3s_task-FRESHMOTOR_nirs.snirf", { requireGoodShortChannels: true }],
  ["motor_all", "ds005963_sub-01_ses-right3s_task-FRESHMOTOR_nirs.snirf", { requireGoodShortChannels: false }],
  ["audio_good", "ds005964_sub-04_ses-01_task-FRESHAUDIO_nirs.snirf", { requireGoodShortChannels: true }],
  ["audio_all", "ds005964_sub-04_ses-01_task-FRESHAUDIO_nirs.snirf", { requireGoodShortChannels: false }],
]) {
  const { res, elapsedMs } = await runOne(`${tmpDir}/${fn}`, opts);
  packArray2D(flattenPairs(res.odRaw), `${tmpDir}/js_${tag}_od.f64`);
  packArray2D(flattenPairs(res.odAfterTddr), `${tmpDir}/js_${tag}_tddr.f64`);
  packArray2D(flattenPairs(res.odAfterScr), `${tmpDir}/js_${tag}_scr.f64`);
  packArray2D(flattenHaemo(res.haemoRaw), `${tmpDir}/js_${tag}_haemo_unfilt.f64`);
  packArray2D(flattenHaemo(res.haemo), `${tmpDir}/js_${tag}_haemo_filt.f64`);
  report[tag] = {
    elapsedMs,
    summary: res.summary,
    channels: res.channels,
    hrf: res.hrf,
    warnings: res.warnings,
  };
}

// Gate 3: Homer3 Motion-Yucel2014 (auto -> MBLL withheld, OD+TDDR computed)
{
  const { res, elapsedMs } = await runOne(`${tmpDir}/ds005929_sub-6016_ses-1_task-MA_run-01_nirs.snirf`, { lengthUnit: "auto" });
  packArray2D(flattenPairs(res.odRaw), `${tmpDir}/js_motion_od.f64`);
  packArray2D(flattenPairs(res.odAfterTddr), `${tmpDir}/js_motion_tddr.f64`);
  report.motion = {
    elapsedMs,
    summary: res.summary,
    nEvents: res.events.length,
    warnings: res.warnings,
  };
}

// Gate 4: Synthetic chunked+gzip+shuffle SNIRF
{
  const { res: resClean } = await runOne(`${tmpDir}/synthetic_chunked.snirf`, {
    applyTddr: false,
    applyShortChannel: true,
    highpassHz: 0,
    lowpassHz: 0,
    epochStartSec: -2,
    epochEndSec: 15,
    taskWindowStartSec: 3,
    taskWindowEndSec: 8,
  });
  const { res: resMotion } = await runOne(`${tmpDir}/synthetic_chunked.snirf`, {
    applyTddr: true,
    applyShortChannel: true,
    highpassHz: 0.01,
    lowpassHz: 0.2,
    epochStartSec: -2,
    epochEndSec: 15,
    taskWindowStartSec: 3,
    taskWindowEndSec: 8,
  });
  const { res: resDirect } = await runOne(`${tmpDir}/synthetic_chunked.snirf`, {
    applyTddr: false,
    applyShortChannel: false,
    highpassHz: 0,
    lowpassHz: 0,
  });
  report.synthetic = {
    summaryClean: resClean.summary,
    cleanPairHrf: resClean.hrf.resultsByCondition.task.channels[1],
    motionPairHrf: resMotion.hrf.resultsByCondition.task.channels[2],
    directMbllCh1Hbo: Array.from(resDirect.haemoRaw.hbo[1].slice(0, 20)),
    warnings: resMotion.warnings,
  };
}

writeFileSync(`${tmpDir}/js_report.json`, JSON.stringify(report));
console.log("JS engine run complete.");
"""


def main():
    write_fixture = "--write-fixture" in sys.argv
    print("[1/4] Checking pinned OpenNeuro CC0 datasets...")
    ensure_datasets()

    print("[2/4] Running pinned MNE-Python v1.9.0 + SciPy v1.15.2 container oracle...")
    oracle_py = TMP_DIR / "_run_oracle.py"
    oracle_py.write_text(CONTAINER_ORACLE_SCRIPT, encoding="utf-8")
    subprocess.run(
        [
            "docker", "run", "--rm", "-i",
            "-v", f"{TMP_DIR}:/data",
            PYTHON_IMAGE,
            "bash", "-c",
            "pip install --quiet --no-cache-dir numpy==2.2.4 scipy==1.15.2 h5py==3.13.0 mne==1.9.0 mne-nirs==0.7.1 && python3 /data/_run_oracle.py",
        ],
        check=True,
    )

    print("[3/4] Running pure-JS @neurodesk/fnirs-explorer engine via Node.js (h5wasm ESM)...")
    js_script = TMP_DIR / "_run_js.mjs"
    js_script.write_text(JS_RUNNER_SCRIPT, encoding="utf-8")
    subprocess.run(
        ["node", str(js_script), str(TMP_DIR), str(REPO_ROOT / "packages" / "fnirs-explorer" / "src" / "index.js")],
        cwd=str(REPO_ROOT),
        check=True,
    )

    print("[4/4] Comparing JS outputs against container oracles...")
    compare_py = TMP_DIR / "_compare.py"
    compare_py.write_text(
        r"""
import json, sys
import numpy as np

tmp = sys.argv[1]
write_fixture = sys.argv[2] == "1"
fixture_out = sys.argv[3]

oracle = json.load(open(f"{tmp}/oracle_summary.json"))
js = json.load(open(f"{tmp}/js_report.json"))

def load_js_f64(path, shape):
    return np.fromfile(path, dtype=np.float64).reshape(shape)

def check_fresh(tag, okey, label):
    onpz = np.load(f"{tmp}/oracle_{tag}.npz")
    orep = oracle[okey]
    jrep = js[tag]
    shape = onpz["od"].shape
    j_od = load_js_f64(f"{tmp}/js_{tag}_od.f64", shape)
    j_tddr = load_js_f64(f"{tmp}/js_{tag}_tddr.f64", shape)
    j_scr = load_js_f64(f"{tmp}/js_{tag}_scr.f64", shape)
    j_hunf = load_js_f64(f"{tmp}/js_{tag}_haemo_unfilt.f64", shape)
    j_hflt = load_js_f64(f"{tmp}/js_{tag}_haemo_filt.f64", shape)

    err_od = float(np.max(np.abs(j_od - onpz["od"])))
    err_tddr = float(np.max(np.abs(j_tddr - onpz["tddr"])))
    err_scr = float(np.max(np.abs(j_scr - onpz["scr"])))
    err_mbll = float(np.max(np.abs(j_hunf - onpz["haemo_unfilt_uM"])))
    err_bp = float(np.max(np.abs(j_hflt - onpz["haemo_filt_uM"])))

    j_sci = np.array([c["sci"] for c in jrep["channels"]], dtype=np.float64)
    o_sci_but = np.array(orep["sci_but_pairs"], dtype=np.float64)
    o_sci_fir = np.array(orep["sci_mne_fir_pairs"], dtype=np.float64)
    err_sci = float(np.max(np.abs(j_sci - o_sci_but)))
    fir_agree = int(np.sum((j_sci >= 0.7) == (o_sci_fir >= 0.7)))

    # HRF comparison per condition across all channels
    max_hrf_err = 0.0
    for cond, o_hrf in orep["hrf"].items():
        j_hrf = jrep["hrf"]["resultsByCondition"][cond]
        assert j_hrf["nTrials"] == o_hrf["n_trials"], f"{label} {cond} trial count mismatch"
        o_mat = np.array(o_hrf["data_uM"], dtype=np.float64)
        j_rows = []
        for ch in j_hrf["channels"]:
            j_rows.append(ch["meanHbo"])
            j_rows.append(ch["meanHbr"])
        j_mat = np.array(j_rows, dtype=np.float64)
        e = float(np.max(np.abs(j_mat - o_mat)))
        if e > max_hrf_err: max_hrf_err = e

    print(f"\n=== {label} ({jrep['elapsedMs']:.1f} ms JS, {jrep['summary']['goodPairs']}/{jrep['summary']['totalPairs']} good pairs) ===")
    print(f"  OD vs MNE             : max_abs = {err_od:.3e} OD")
    print(f"  SCI vs SciPy Butter4  : max_abs = {err_sci:.3e} (vs MNE FIR pass/fail: {fir_agree}/{len(j_sci)} = {100*fir_agree/len(j_sci):.2f}%)")
    print(f"  TDDR vs MNE _TDDR     : max_abs = {err_tddr:.3e} OD")
    print(f"  SCR vs Scholkmann     : max_abs = {err_scr:.3e} OD")
    print(f"  MBLL vs MNE (uM)      : max_abs = {err_mbll:.3e} uM")
    print(f"  Bandpass vs SciPy     : max_abs = {err_bp:.3e} uM")
    print(f"  HRF vs MNE Epochs     : max_abs = {max_hrf_err:.3e} uM")
    print(f"  Summary: cond={jrep['summary']['activeCondition']} top={jrep['summary']['topChannelId']} HbO={jrep['summary']['topChannelTaskMeanHbo']:+.4f} uM HbR={jrep['summary']['topChannelTaskMeanHbr']:+.4f} uM grandHbO={jrep['summary']['grandTaskMeanHbo']:+.4f} uM")

    assert err_od <= 1e-13, f"{label} OD error {err_od}"
    assert err_sci <= 1e-12, f"{label} SCI error {err_sci}"
    assert err_tddr <= 1e-11, f"{label} TDDR error {err_tddr}"
    assert err_scr <= 1e-13, f"{label} SCR error {err_scr}"
    assert err_mbll <= 1e-12, f"{label} MBLL error {err_mbll}"
    assert err_bp <= 1e-11, f"{label} Bandpass error {err_bp}"
    assert max_hrf_err <= 1e-12, f"{label} HRF error {max_hrf_err}"
    return {
        "err_od": err_od, "err_sci": err_sci, "err_tddr": err_tddr,
        "err_scr": err_scr, "err_mbll": err_mbll, "err_bp": err_bp, "err_hrf": max_hrf_err,
        "fir_agree": f"{fir_agree}/{len(j_sci)}",
    }

m_good = check_fresh("motor_good", "motor_good_short", "Gate 1a: FRESH Motor ds005963 (default good-SCI SCR)")
m_all = check_fresh("motor_all", "motor_all_short", "Gate 1b: FRESH Motor ds005963 (mne-nirs PR #745 all-short SCR)")
a_good = check_fresh("audio_good", "audio_good_short", "Gate 2a: FRESH Audio ds005964 (default good-SCI SCR)")
a_all = check_fresh("audio_all", "audio_all_short", "Gate 2b: FRESH Audio ds005964 (mne-nirs PR #745 all-short SCR)")

# Gate 3: Motion-Yucel2014 Homer3 stress test
om = np.load(f"{tmp}/oracle_motion.npz")
jm = js["motion"]
j_m_od = load_js_f64(f"{tmp}/js_motion_od.f64", om["od"].shape)
j_m_tddr = load_js_f64(f"{tmp}/js_motion_tddr.f64", om["tddr"].shape)
# Pair ordering in JS pairs columns by (sourceIndex, detectorIndex) sorted by wavelength, verify matching rows via min-distance
# In ds005929, columns 0..13 are 690 nm and 14..27 are 830 nm, so pair p has [p, p+14]
o_od_paired = np.vstack([row for p in range(14) for row in (om["od"][p], om["od"][p + 14])])
o_tddr_paired = np.vstack([row for p in range(14) for row in (om["tddr"][p], om["tddr"][p + 14])])
err_m_od = float(np.max(np.abs(j_m_od - o_od_paired)))
err_m_tddr = float(np.max(np.abs(j_m_tddr - o_tddr_paired)))
print(f"\n=== Gate 3: Homer3 Motion-Yucel2014 ds005929 ({jm['elapsedMs']:.1f} ms JS, mbllAvailable={jm['summary']['mbllAvailable']}, nEvents={jm['nEvents']}) ===")
print(f"  OD vs MNE formula     : max_abs = {err_m_od:.3e} OD")
print(f"  TDDR vs MNE _TDDR     : max_abs = {err_m_tddr:.3e} OD (max |delta OD| = {jm['summary']['tddrMaxDeltaOd']:.4f})")
assert jm["summary"]["mbllAvailable"] is False, "Gate 3 must withhold MBLL on implausible 3mm geometry!"
assert jm["nEvents"] == 35, f"Gate 3 expected 35 deduplicated events (7x5), got {jm['nEvents']}"
assert err_m_od <= 1e-13, f"Gate 3 OD error {err_m_od}"
assert err_m_tddr <= 1e-11, f"Gate 3 TDDR error {err_m_tddr}"

# Gate 4: Synthetic chunked+gzip+shuffle SNIRF
syn_o = oracle["synthetic"]
syn_j = js["synthetic"]
direct_err = float(np.max(np.abs(np.array(syn_j["directMbllCh1Hbo"]) - np.array(syn_o["mne_direct_mbll_ch1_hbo"]))))
clean_peak_err = abs(syn_j["cleanPairHrf"]["peakHbo"] - syn_o["clean_peak_hbo_true"])
clean_hbr_min = float(np.min(syn_j["cleanPairHrf"]["meanHbr"]))
clean_hbr_err = abs(clean_hbr_min - syn_o["clean_min_hbr_true"])
mot_peak = syn_j["motionPairHrf"]["peakHbo"]
print(f"\n=== Gate 4: Synthetic Chunked+Gzip+Shuffle Ground Truth ===")
print(f"  Direct MBLL vs MNE    : max_abs = {direct_err:.3e} uM")
print(f"  Clean SCR+MBLL peak   : HbO={syn_j['cleanPairHrf']['peakHbo']:+.4f} (true {syn_o['clean_peak_hbo_true']:+.4f}, err={clean_peak_err:.3e} uM) | HbR min={clean_hbr_min:+.4f} (true {syn_o['clean_min_hbr_true']:+.4f}, err={clean_hbr_err:.3e} uM)")
print(f"  Motion-step TDDR+SCR  : recovered HbO peak={mot_peak:+.4f} uM (with 0.01-0.2 Hz bandpass + 0.25 OD step)")
assert direct_err <= 1e-12, f"Gate 4 direct MBLL error {direct_err}"
assert clean_peak_err <= 0.05, f"Gate 4 clean peak HbO error {clean_peak_err}"
assert clean_hbr_err <= 0.05, f"Gate 4 clean min HbR error {clean_hbr_err}"
assert mot_peak > 1.0, f"Gate 4 motion step recovery too low: {mot_peak}"

print("\nALL 4 LIVE CONTAINER VERIFICATION GATES PASSED!")

if write_fixture:
    # Freeze compact CC0 oracle vectors (first 256 samples of 2 motor channels + 2 audio channels + summary expectations)
    om_good = np.load(f"{tmp}/oracle_motor_good.npz")
    oa_good = np.load(f"{tmp}/oracle_audio_good.npz")
    # Save exact MNE OD, TDDR, MBLL on a 256-sample slice of real CC0 FRESH Motor S13_D18 (pair 55) + S6_D2 (pair 24)
    p_s13 = oracle["motor_good_short"]["pair_ids"].index("S13_D18")
    p_s6 = oracle["motor_good_short"]["pair_ids"].index("S6_D2")
    fixture = {
        "oracle": {
            "container": "python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016",
            "mne": "1.9.0",
            "scipy": "1.15.2",
            "numpy": "2.2.4",
            "h5py": "3.13.0",
            "mne_nirs_scr_reference": "PR #745 (commit 65bd6e8, wavelength-matched Scholkmann 2014 Eq. 26-27)",
        },
        "motor_ds005963_summary": {
            "sfreq": oracle["motor_good_short"]["sfreq"],
            "goodPairs": js["motor_good"]["summary"]["goodPairs"],
            "totalPairs": js["motor_good"]["summary"]["totalPairs"],
            "medianSci": js["motor_good"]["summary"]["medianSci"],
            "S13_D18_taskMeanHbo": js["motor_good"]["hrf"]["resultsByCondition"]["motor"]["channels"][p_s13]["taskMeanHbo"],
            "S13_D18_taskMeanHbr": js["motor_good"]["hrf"]["resultsByCondition"]["motor"]["channels"][p_s13]["taskMeanHbr"],
            "S6_D2_taskMeanHbo": js["motor_good"]["hrf"]["resultsByCondition"]["motor"]["channels"][p_s6]["taskMeanHbo"],
            "S6_D2_taskMeanHbr": js["motor_good"]["hrf"]["resultsByCondition"]["motor"]["channels"][p_s6]["taskMeanHbr"],
            "grandTaskMeanHbo": js["motor_good"]["summary"]["grandTaskMeanHbo"],
        },
        "audio_ds005964_summary": {
            "sfreq": oracle["audio_good_short"]["sfreq"],
            "goodPairs": js["audio_good"]["summary"]["goodPairs"],
            "totalPairs": js["audio_good"]["summary"]["totalPairs"],
            "medianSci": js["audio_good"]["summary"]["medianSci"],
            "Speech_grandTaskMeanHbo": js["audio_good"]["hrf"]["resultsByCondition"]["Speech"]["grandAverage"]["taskMeanHbo"],
            "Noise_grandTaskMeanHbo": js["audio_good"]["hrf"]["resultsByCondition"]["Noise"]["grandAverage"]["taskMeanHbo"],
            "Control_grandTaskMeanHbo": js["audio_good"]["hrf"]["resultsByCondition"]["Control"]["grandAverage"]["taskMeanHbo"],
            "Speech_topChannelId": js["audio_good"]["summary"]["topChannelId"],
            "Speech_topTaskMeanHbo": js["audio_good"]["summary"]["topChannelTaskMeanHbo"],
            "Speech_topTaskMeanHbr": js["audio_good"]["summary"]["topChannelTaskMeanHbr"],
        },
        "cc0_tddr_mbll_slice": {
            "description": "400-sample excerpt of CC0 ds005963 S13_D18 with exact slice-level MNE-Python v1.9.0 (_TDDR on first 200 samples, beer_lambert_law ppf=6.0) and SciPy v1.15.2 (Butter4 SCI & 0.01-0.20 Hz bandpass) oracle references",
            **oracle["slice_oracle"],
        },
    }
    with open(fixture_out, "w") as fp:
        json.dump(fixture, fp, indent=2)
    print(f"Wrote staging fixture -> {fixture_out}")
""",
        encoding="utf-8",
    )

    fixture_path = REPO_ROOT / "packages" / "fnirs-explorer" / "test" / "fixtures" / "fnirs-oracle-reference.json"
    staged_fixture = TMP_DIR / "fnirs-oracle-reference.staging.json"
    subprocess.run(
        [
            "docker", "run", "--rm", "-i",
            "-v", f"{TMP_DIR}:/data",
            PYTHON_IMAGE,
            "bash", "-c",
            f"pip install --quiet --no-cache-dir numpy==2.2.4 && python3 /data/_compare.py /data {'1' if write_fixture else '0'} /data/{staged_fixture.name}",
        ],
        check=True,
    )
    if write_fixture:
        if fixture_path.exists():
            try:
                fixture_path.unlink()
            except PermissionError:
                pass
        fixture_path.write_text(staged_fixture.read_text(encoding="utf-8"), encoding="utf-8")
        print(f"Wrote host-owned offline oracle fixture -> {fixture_path}")


if __name__ == "__main__":
    main()
