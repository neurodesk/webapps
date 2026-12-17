#!/usr/bin/env python3
"""Independent Python/NumPy/SciPy reference verification for @neurodesk/t1-mapping.

Suite 1: Synthetic multi-angle VFA (with B1+ inhomogeneity, 90° and obtuse angles),
         9-TI magnitude & signed Inversion Recovery (including all-pre-null CSF in both
         magnitude and signed modes), and 8-TI MOLLI Look-Locker verified against
         scipy.optimize.least_squares.
Suite 2: Real CC BY 4.0 Philips 3T human renal MOLLI (Zenodo 5846750, pinned at
         neurodeskorg/webapps@f669d2da44f869214a17408565b78955f4381621) verified against
         independent exhaustive-split SciPy least_squares across 150 strided valid voxels
         plus 50 strided rejected foreground voxels.
Suite 3: Real CC BY 4.0 Siemens Prisma 3T human brain VFA SPGR + TB1EPI B1+ map
         (OSF k4bs5 ds-mpm, TR = 25 ms, FA = 6° & 21°, pinned at
         neurodeskorg/webapps@f669d2da44f869214a17408565b78955f4381621) verified against
         independent B1+-corrected NumPy SPGR (direct Float64 comparison) across 250 voxels.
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

import nibabel as nib
import numpy as np
from scipy.optimize import least_squares

REPO_ROOT = Path(__file__).resolve().parents[3]
PKG_ROOT = Path(__file__).resolve().parents[1]

HF_COMMIT = "f669d2da44f869214a17408565b78955f4381621"
HF_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/t1-mapping/examples"
HF_FILES = {
    "renal_molli_3t.nii.gz": "18d6271244a84129a03187374541fbb6786558a9f8faa54e63be5dee158f421e",
    "brain_vfa_spgr.nii.gz": "ff9654b6e97c6690b10c48350873f8d244d2a079b5376c1ffc6874846de7b5da",
    "brain_vfa_b1_pct.nii.gz": "8d59f8f9da6e65d07e19338952e08367917fa27e6420fb68b42cfeb91565b7ab",
}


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


def spgr_model(m0: float, t1: float, tr: float, alphas_deg: np.ndarray, b1: float = 1.0) -> np.ndarray:
    rad = np.deg2rad(alphas_deg * b1)
    e1 = math.exp(-tr / t1)
    return m0 * (1.0 - e1) * np.sin(rad) / (1.0 - e1 * np.cos(rad))


def scipy_ir_exhaustive(tis: np.ndarray, obs: np.ndarray, is_magnitude: bool, t1_lo: float = 50.0, t1_hi: float = 6000.0):
    """Completely independent exhaustive-split SciPy least_squares oracle."""
    order = np.argsort(tis)
    ts = tis[order]
    ys = obs[order]
    m = len(ts)
    if not is_magnitude:
        splits = [None]
    else:
        cuts = [0] + [i for i in range(1, m) if ts[i] != ts[i - 1]]
        splits = cuts

    best = None
    for cut in splits:
        y_signed = ys.copy() if cut is None else np.where(np.arange(m) < cut, -ys, ys)
        for t1_init in (250.0, 900.0, 2200.0):
            e0 = np.exp(-ts / t1_init)
            A_mat = np.column_stack([np.ones(m), e0])
            ab0, _, _, _ = np.linalg.lstsq(A_mat, y_signed, rcond=None)

            def resid(th):
                a_, b_, t1_ = th
                return a_ + b_ * np.exp(-ts / t1_) - y_signed

            fit = least_squares(
                resid,
                [ab0[0], ab0[1], t1_init],
                bounds=([-np.inf, -np.inf, t1_lo], [np.inf, np.inf, t1_hi]),
                method="trf",
                ftol=1e-12,
                xtol=1e-12,
                gtol=1e-12,
            )
            a_, b_, t1_ = fit.x
            pred = a_ + b_ * np.exp(-ts / t1_)
            sse = float(np.sum((np.abs(pred) - ys) ** 2)) if is_magnitude else float(np.sum((pred - ys) ** 2))
            if best is None or sse < best["sse"]:
                best = {"a": float(a_), "b": float(b_), "t1": float(t1_), "sse": sse}
    if best is not None and is_magnitude and best["b"] > 0:
        best["a"] = -best["a"]
        best["b"] = -best["b"]
    return best


def classify_molli_oracle(sp: dict, t1_lo: float = 50.0, t1_hi: float = 6000.0) -> bool:
    if not (sp["a"] > 0 and sp["b"] < 0):
        return False
    if sp["t1"] <= t1_lo * (1 + 1e-4) or sp["t1"] >= t1_hi * (1 - 1e-4):
        return False
    inv_ratio = -sp["b"] / sp["a"]
    if not (inv_ratio > 1.0):
        return False
    t1 = sp["t1"] * (inv_ratio - 1.0)
    return t1_lo <= t1 <= t1_hi


def suite_1_synthetic() -> None:
    print("=== Suite 1: Synthetic VFA, IR (Magnitude & Signed), and MOLLI vs SciPy ===")
    rng = np.random.default_rng(42)
    alphas = np.array([5.0, 15.0, 35.0, 90.0, 120.0])
    tr = 20.0
    b1 = 0.88
    s_vfa = spgr_model(4200.0, 1080.0, tr, alphas, b1) + rng.normal(0.0, 8.0, size=len(alphas))

    def vfa_res(th):
        return spgr_model(th[0], th[1], tr, alphas, b1) - s_vfa

    sp_vfa = least_squares(vfa_res, [4000.0, 1000.0], bounds=([0.0, 50.0], [np.inf, 6000.0]), ftol=1e-13, xtol=1e-13)

    tis_ir = np.array([350, 500, 650, 800, 950, 1100, 1250, 1400, 1700], dtype=np.float64)
    s_ir_mag = np.abs(120.0 - 230.0 * np.exp(-tis_ir / 940.0)) + rng.normal(0.0, 0.4, size=len(tis_ir))
    s_ir_mag = np.maximum(0.0, s_ir_mag)
    s_csf_signed = 100.0 - 198.0 * np.exp(-tis_ir / 3350.0)
    s_csf_mag = np.abs(s_csf_signed)
    tis_molli = np.array([118, 201, 1118, 1205, 2118, 2201, 3118, 4118], dtype=np.float64)
    s_molli = np.abs(250.0 - 540.0 * np.exp(-tis_molli / 1080.0)) + rng.normal(0.0, 0.8, size=len(tis_molli))
    s_molli = np.maximum(0.0, s_molli)

    sp_ir_mag = scipy_ir_exhaustive(tis_ir, s_ir_mag, True)
    sp_csf = scipy_ir_exhaustive(tis_ir, s_csf_signed, False)
    sp_csf_mag = scipy_ir_exhaustive(tis_ir, s_csf_mag, True)
    sp_molli = scipy_ir_exhaustive(tis_molli, s_molli, True)
    sp_molli_t1 = sp_molli["t1"] * (-sp_molli["b"] / sp_molli["a"] - 1.0)

    script = f"""
import {{ fitVfaVoxel, fitIrVoxel, prepareIrAcquisition }} from '{(PKG_ROOT / "src/index.js").as_posix()}';
const vfa = fitVfaVoxel(Float64Array.from({json.dumps(s_vfa.tolist())}), Float64Array.from({json.dumps(alphas.tolist())}), {tr}, {{ estimator: 'nlls', b1Factor: {b1} }});
const acqIr = prepareIrAcquisition(Float64Array.from({json.dumps(tis_ir.tolist())}));
const irMag = fitIrVoxel(Float64Array.from({json.dumps(s_ir_mag.tolist())}), acqIr, {{ dataType: 'magnitude', mode: 'ir' }});
const csf = fitIrVoxel(Float64Array.from({json.dumps(s_csf_signed.tolist())}), acqIr, {{ dataType: 'signed', mode: 'ir' }});
const csfMag = fitIrVoxel(Float64Array.from({json.dumps(s_csf_mag.tolist())}), acqIr, {{ dataType: 'magnitude', mode: 'ir' }});
const acqM = prepareIrAcquisition(Float64Array.from({json.dumps(tis_molli.tolist())}));
const molli = fitIrVoxel(Float64Array.from({json.dumps(s_molli.tolist())}), acqM, {{ dataType: 'magnitude', mode: 'molli' }});
console.log(JSON.stringify({{ vfa, irMag, csf, csfMag, molli }}));
"""
    js = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True))

    vfa_err = abs(js["vfa"]["t1Ms"] - sp_vfa.x[1]) / sp_vfa.x[1]
    ir_err = abs(js["irMag"]["t1Ms"] - sp_ir_mag["t1"]) / sp_ir_mag["t1"]
    csf_err = abs(js["csf"]["t1Ms"] - sp_csf["t1"]) / sp_csf["t1"]
    csf_mag_err = abs(js["csfMag"]["t1Ms"] - sp_csf_mag["t1"]) / sp_csf_mag["t1"]
    molli_t1_err = abs(js["molli"]["t1Ms"] - sp_molli_t1) / sp_molli_t1
    molli_ts_err = abs(js["molli"]["t1StarMs"] - sp_molli["t1"]) / sp_molli["t1"]
    print(f"  VFA 5-angle + B1+ (90/120deg): rel |dT1| = {vfa_err:.2e}")
    print(f"  IR 9-TI magnitude            : rel |dT1| = {ir_err:.2e}")
    print(f"  IR 9-TI signed all-neg CSF   : rel |dT1| = {csf_err:.2e}")
    print(f"  IR 9-TI magnitude pre-null   : rel |dT1| = {csf_mag_err:.2e}")
    print(f"  MOLLI 8-TI magnitude         : rel |dT1*| = {molli_ts_err:.2e} | rel |dT1| = {molli_t1_err:.2e}")
    assert max(vfa_err, ir_err, csf_err, csf_mag_err, molli_t1_err, molli_ts_err) < 1e-7


def suite_2_real_renal_molli(work_dir: Path) -> None:
    print("\n=== Suite 2: Real CC BY 4.0 Philips 3T Human Renal MOLLI (Zenodo 5846750) ===")
    cache = Path(tempfile.gettempdir()) / "t1-mapping-cache"
    paths = {k: ensure_file(cache / k, f"{HF_BASE}/{k}", sha) for k, sha in HF_FILES.items()}

    img = nib.load(str(paths["renal_molli_3t.nii.gz"]))
    data_xyzt = np.asarray(img.get_fdata(dtype=np.float32), dtype=np.float32)
    nx, ny, nz, nt = data_xyzt.shape
    data_tzyx = np.ascontiguousarray(data_xyzt.transpose(3, 2, 1, 0), dtype=np.float32)
    raw_path = work_dir / "molli_input.f32"
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    data_tzyx.tofile(raw_path)

    tis = np.array([118, 201, 1118, 1205, 2118, 2201, 3118, 4118], dtype=np.float64)
    zooms = tuple(float(np.linalg.norm(img.affine[:3, i])) for i in range(3))
    vox_vol = zooms[0] * zooms[1] * zooms[2]

    t0 = time.perf_counter()
    script = f"""
import fs from 'node:fs';
import {{ analyzeT1Mapping, buildAbsSignalMask }} from '{(PKG_ROOT / "src/index.js").as_posix()}';

const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const maskRes = buildAbsSignalMask(data, {nx * ny * nz}, {nt}, 10);
fs.writeFileSync({json.dumps(str(work_dir))} + '/molli_fgMask.bin', Buffer.from(maskRes.mask.buffer));
const res = analyzeT1Mapping({{
  mode: 'molli',
  data,
  dims: [{nx}, {ny}, {nz}],
  frames: {nt},
  voxelVolumeMm3: {vox_vol},
  inversionTimesMs: '118, 201, 1118, 1205, 2118, 2201, 3118, 4118',
  irDataType: 'magnitude',
  t1MinMs: 50,
  t1MaxMs: 6000,
  t1StarMinMs: 50,
  t1StarMaxMs: 6000,
  maskThresholdPct: 10,
  minR2: 0.9,
}});
for (const [k, arr] of Object.entries(res.maps)) {{
  fs.writeFileSync({json.dumps(str(work_dir))} + '/molli_' + k + '.bin', Buffer.from(arr.buffer));
}}
console.log(JSON.stringify({{ wholeSummary: res.wholeSummary, diagnostics: res.diagnostics }}));
"""
    js_res = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True))
    dt = time.perf_counter() - t0

    n_vox = nx * ny * nz
    js_fg = np.fromfile(work_dir / "molli_fgMask.bin", dtype=np.uint8)
    js_valid = np.fromfile(work_dir / "molli_validMask.bin", dtype=np.uint8)
    js_t1 = np.fromfile(work_dir / "molli_t1Ms.bin", dtype=np.float32)
    js_ts = np.fromfile(work_dir / "molli_t1StarMs.bin", dtype=np.float32)
    js_r2 = np.fromfile(work_dir / "molli_fitR2.bin", dtype=np.float32)

    ws = js_res["wholeSummary"]
    diag = js_res["diagnostics"]
    print(
        f"JS Node runtime: {dt:.2f}s | shape=({nx},{ny},{nz},{nt}) | "
        f"eligible={diag['eligibleVoxels']}, fitted={diag['fittedVoxels']}, valid={diag['validVoxels']}"
    )
    print(
        f"  Whole-mask medians: T1={ws['t1Ms']['median']:.2f} ms, T1*={ws['t1StarMs']['median']:.2f} ms, "
        f"R1={ws['r1S1']['median']:.4f} s-1, B/A={ws['invRatio']['median']:.4f}, fitR2={ws['fitR2']['median']:.4f}"
    )

    valid_idx = np.flatnonzero(js_valid)
    rej_idx = np.flatnonzero((js_fg > 0) & (js_valid == 0))
    sample_valid = valid_idx[:: max(1, len(valid_idx) // 150)][:150]
    sample_rej = rej_idx[:: max(1, len(rej_idx) // 50)][:50]
    sample_all = np.concatenate([sample_valid, sample_rej])
    flat_sig = data_tzyx.reshape(nt, n_vox).astype(np.float64)

    f64_script = f"""
import fs from 'node:fs';
import {{ fitIrVoxel, prepareIrAcquisition }} from '{(PKG_ROOT / "src/index.js").as_posix()}';
const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const acq = prepareIrAcquisition(Float64Array.from({json.dumps(tis.tolist())}));
const idxs = {json.dumps([int(i) for i in sample_all])};
const out = idxs.map((v) => {{
  const s = new Float64Array({nt});
  for (let f = 0; f < {nt}; f++) s[f] = data[f * {n_vox} + v];
  return fitIrVoxel(s, acq, {{ dataType: 'magnitude', mode: 'molli' }});
}});
console.log(JSON.stringify(out));
"""
    js_f64 = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", f64_script], cwd=str(REPO_ROOT), text=True))

    sse_rels = []
    t1_rels = []
    for v, jf in zip(sample_valid, js_f64[: len(sample_valid)]):
        sp = scipy_ir_exhaustive(tis, flat_sig[:, v], True)
        rel_sse = abs(jf["sse"] - sp["sse"]) / max(1e-12, sp["sse"])
        sse_rels.append(rel_sse)
        if sp["a"] > 0 and sp["b"] < 0 and rel_sse < 1e-5:
            sp_t1 = sp["t1"] * (-sp["b"] / sp["a"] - 1.0)
            t1_rels.append(abs(jf["t1Ms"] - sp_t1) / max(1e-6, sp_t1))

    rej_disagreements = 0
    for v, jf in zip(sample_rej, js_f64[len(sample_valid) :]):
        sp = scipy_ir_exhaustive(tis, flat_sig[:, v], True)
        sp_ok = classify_molli_oracle(sp)
        ys = flat_sig[:, v]
        sst = float(np.sum((ys - np.mean(ys)) ** 2))
        sp_r2 = 1.0 - sp["sse"] / sst if sst > 1e-24 else 0.0
        sp_pass = sp_ok and sp_r2 >= 0.9
        js_pass = jf["ok"] and jf["r2"] >= 0.9
        if sp_pass != js_pass:
            rej_disagreements += 1

    med_sse = float(np.median(sse_rels))
    p95_sse = float(np.percentile(sse_rels, 95))
    med_t1 = float(np.median(t1_rels))
    max_t1 = float(np.max(t1_rels))
    print(
        f"  JS Float64 vs exhaustive SciPy ({len(sample_valid)} valid + {len(sample_rej)} rejected): "
        f"median |rel SSE|={med_sse:.2e} (p95={p95_sse:.2e}) | "
        f"median |rel dT1|={med_t1:.2e} (max={max_t1:.2e}) | rej disagreements={rej_disagreements}"
    )
    assert med_sse < 1e-10 and p95_sse < 1e-6 and med_t1 < 1e-6 and rej_disagreements == 0

    bg_idx = int(np.flatnonzero(js_valid == 0)[0])
    cortex_cand = valid_idx[(js_t1[valid_idx] > 1050) & (js_t1[valid_idx] < 1300) & (js_r2[valid_idx] > 0.98)]
    medulla_cand = valid_idx[(js_t1[valid_idx] > 1450) & (js_t1[valid_idx] < 1850) & (js_r2[valid_idx] > 0.98)]
    c_idx = int(cortex_cand[len(cortex_cand) // 2])
    m_idx = int(medulla_cand[len(medulla_cand) // 2])
    print(
        f"  Reference voxels: bg={bg_idx} | "
        f"v1={c_idx} (T1={js_t1[c_idx]:.6f}, T1*={js_ts[c_idx]:.6f}, R2={js_r2[c_idx]:.6f}) | "
        f"v2={m_idx} (T1={js_t1[m_idx]:.6f}, T1*={js_ts[m_idx]:.6f}, R2={js_r2[m_idx]:.6f})"
    )


def suite_3_real_brain_vfa(work_dir: Path) -> None:
    print("\n=== Suite 3: Real CC BY 4.0 Siemens Prisma 3T Human Brain VFA SPGR + TB1+ (OSF k4bs5 ds-mpm) ===")
    cache = Path(tempfile.gettempdir()) / "t1-mapping-cache"
    paths = {k: ensure_file(cache / k, f"{HF_BASE}/{k}", sha) for k, sha in HF_FILES.items()}

    img = nib.load(str(paths["brain_vfa_spgr.nii.gz"]))
    b1_img = nib.load(str(paths["brain_vfa_b1_pct.nii.gz"]))
    data_xyzt = np.asarray(img.get_fdata(dtype=np.float32), dtype=np.float32)
    b1_xyz = np.asarray(b1_img.get_fdata(dtype=np.float32), dtype=np.float32)
    nx, ny, nz, nt = data_xyzt.shape
    data_tzyx = np.ascontiguousarray(data_xyzt.transpose(3, 2, 1, 0), dtype=np.float32)
    b1_zyx = np.ascontiguousarray(b1_xyz.transpose(2, 1, 0), dtype=np.float32)
    raw_path = work_dir / "vfa_input.f32"
    b1_path = work_dir / "vfa_b1.f32"
    data_tzyx.tofile(raw_path)
    b1_zyx.tofile(b1_path)

    zooms = tuple(float(np.linalg.norm(img.affine[:3, i])) for i in range(3))
    vox_vol = zooms[0] * zooms[1] * zooms[2]

    t0 = time.perf_counter()
    script = f"""
import fs from 'node:fs';
import {{ analyzeT1Mapping }} from '{(PKG_ROOT / "src/index.js").as_posix()}';

const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const b1Buf = fs.readFileSync({json.dumps(str(b1_path))});
const b1Data = new Float32Array(b1Buf.buffer, b1Buf.byteOffset, b1Buf.byteLength / 4);
const res = analyzeT1Mapping({{
  mode: 'vfa',
  data,
  b1Data,
  b1Units: 'percent',
  dims: [{nx}, {ny}, {nz}],
  frames: {nt},
  voxelVolumeMm3: {vox_vol},
  vfaEstimator: 'nlls',
  trMs: 25,
  flipAnglesDeg: '6, 21',
  t1MinMs: 50,
  t1MaxMs: 6000,
  maskThresholdPct: 10,
  minR2: 0,
}});
for (const [k, arr] of Object.entries(res.maps)) {{
  fs.writeFileSync({json.dumps(str(work_dir))} + '/vfa_' + k + '.bin', Buffer.from(arr.buffer));
}}
console.log(JSON.stringify({{ acquisition: res.acquisition, wholeSummary: res.wholeSummary, diagnostics: res.diagnostics }}));
"""
    js_res = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True))
    dt = time.perf_counter() - t0

    n_vox = nx * ny * nz
    js_valid = np.fromfile(work_dir / "vfa_validMask.bin", dtype=np.uint8)
    valid_idx = np.flatnonzero(js_valid)
    sample_idx = valid_idx[:: max(1, len(valid_idx) // 250)][:250]

    ws = js_res["wholeSummary"]
    diag = js_res["diagnostics"]
    acq = js_res["acquisition"]
    print(
        f"JS Node runtime: {dt:.2f}s | shape=({nx},{ny},{nz},{nt}) | "
        f"eligible={diag['eligibleVoxels']}, valid={diag['validVoxels']} | "
        f"B1+_med={acq['b1ForegroundMedian']*100:.2f}% | "
        f"T1_med={ws['t1Ms']['median']:.2f} ms (IQR={ws['t1Ms']['iqr']:.2f}), R1_med={ws['r1S1']['median']:.4f} s-1"
    )

    f64_script = f"""
import fs from 'node:fs';
import {{ fitVfaVoxel }} from '{(PKG_ROOT / "src/index.js").as_posix()}';
const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const b1Buf = fs.readFileSync({json.dumps(str(b1_path))});
const b1Data = new Float32Array(b1Buf.buffer, b1Buf.byteOffset, b1Buf.byteLength / 4);
const alphas = Float64Array.from([6, 21]);
const idxs = {json.dumps([int(i) for i in sample_idx])};
const out = idxs.map((v) => {{
  const s = Float64Array.from([data[v], data[{n_vox} + v]]);
  return fitVfaVoxel(s, alphas, 25, {{ estimator: 'nlls', b1Factor: b1Data[v] * 0.01 }});
}});
console.log(JSON.stringify(out));
"""
    js_f64 = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", f64_script], cwd=str(REPO_ROOT), text=True))

    flat = data_tzyx.reshape(nt, n_vox).astype(np.float64)
    b1_flat = b1_zyx.reshape(n_vox).astype(np.float64) * 0.01
    max_t1_rel = 0.0
    max_m0_rel = 0.0
    for v, jf in zip(sample_idx, js_f64):
        s1, s2 = flat[0, v], flat[1, v]
        b1f = b1_flat[v]
        a1, a2 = math.radians(6.0 * b1f), math.radians(21.0 * b1f)
        y1, x1 = s1 / math.sin(a1), s1 * math.cos(a1) / math.sin(a1)
        y2, x2 = s2 / math.sin(a2), s2 * math.cos(a2) / math.sin(a2)
        e1 = (y2 - y1) / (x2 - x1)
        t1 = -25.0 / math.log(e1)
        m0 = (y1 - e1 * x1) / (1.0 - e1)
        max_t1_rel = max(max_t1_rel, abs(jf["t1Ms"] - t1) / t1)
        max_m0_rel = max(max_m0_rel, abs(jf["m0"] - m0) / m0)

    print(f"  JS Float64 vs B1+-corrected NumPy SPGR ({len(sample_idx)} voxels): max rel |dT1|={max_t1_rel:.2e}, max rel |dM0|={max_m0_rel:.2e}")
    assert max_t1_rel < 1e-12 and max_m0_rel < 1e-12
    print("\nALL T1 MAPPING REFERENCE VERIFICATION CHECKS PASSED.")


def main() -> int:
    work_dir = Path(tempfile.gettempdir()) / "t1-mapping-verify"
    suite_1_synthetic()
    suite_2_real_renal_molli(work_dir)
    suite_3_real_brain_vfa(work_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
