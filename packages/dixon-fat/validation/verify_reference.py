#!/usr/bin/env python3
"""Independent Python/SciPy reference verification for @neurodesk/dixon-fat.

Compares the shipping JS engine (@neurodesk/dixon-fat) against an independent
NumPy/SciPy (scipy.optimize.least_squares) implementation across:
  1. Synthetic multi-echo complex & magnitude ground truth (0-100% FF, SNR=30 & noiseless).
  2. Real 3T human knee 6-echo GRE slab (Rossi et al. 2023, V7/MEGRE, 84x80x32x6, SHA-256 verified):
     - Spatial regularization lambda sweep across 100% of masked voxels (0.0, 0.005, 0.02, 0.05).
     - Independent SciPy basin parity on 400 stratified W/M/F voxels (asserting FF, R2*, and psi).
     - Magnitude-only full-range parity on 300 stratified knee voxels (including eta=0/1 bound faces).
  3. Dixon Water/Fat pair exact arithmetic parity across all valid voxels.
"""

import hashlib
import json
import math
import os
import subprocess
import tempfile
import urllib.request
from pathlib import Path

import nibabel as nib
import numpy as np
from scipy.optimize import least_squares

REPO_ROOT = Path(__file__).resolve().parents[3]
HF_COMMIT = "7ea7f8f22082a2bccf074e4431b868bb2cf76f89"
HF_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/dixon-fat/examples"
EXPECTED_SHA256 = {
    "knee_megre6_mag.nii.gz": "ba7f1b6110162e0e311f6cb3bda460e4385f6941a54b921a8c2d6e482dc424a4",
    "knee_megre6_phase.nii.gz": "51d22d87ef81332cad44be039ba2485af3292cc4f137f3f971ef0b7770e5c161",
}

# ISMRM Fat-Water Toolbox 6-peak human fat spectrum (Hamilton 2011; Hu et al., MRM 2012)
ISMRM_PPM = np.array([-3.80, -3.40, -2.60, -1.94, -0.39, 0.60], dtype=np.float64)
ISMRM_W = np.array([0.087, 0.693, 0.128, 0.004, 0.039, 0.048], dtype=np.float64)
ISMRM_W /= ISMRM_W.sum()


def fat_dephasing(te_sec, f0_mhz, sign=1):
    return np.sum(
        ISMRM_W[:, None] * np.exp(1j * sign * 2.0 * np.pi * (ISMRM_PPM * f0_mhz)[:, None] * te_sec[None, :]),
        axis=0,
    )


def scipy_fit_complex_voxel(y_complex, te_sec, c_te, psi_init, r2_init, psi_bounds, r2_max=300.0):
    """Independent SciPy TRF least_squares fit of S(t) = exp(i*phi0)*(W + F*c(t))*exp((i*2*pi*psi - R2*)*t)
    with physical W >= 0, F >= 0."""
    s_max = float(np.max(np.abs(y_complex)))
    if s_max <= 0:
        return None
    y = y_complex / s_max

    def init_wf_phi(psi, r2):
        z = y * np.exp(-1j * 2.0 * np.pi * psi * te_sec)
        dec = np.exp(-r2 * te_sec)
        B = np.column_stack([dec, c_te * dec])
        M = np.real(B.conj().T @ B)
        Minv = np.linalg.inv(M)
        v = B.conj().T @ z
        V = np.column_stack([v.real, v.imag])
        H = V.T @ Minv @ V
        _, vecs = np.linalg.eigh(H)
        u = vecs[:, 1]
        phi = math.atan2(u[1], u[0])
        wf = Minv @ (V @ u)
        if wf[0] + wf[1] < 0:
            wf = -wf
            phi = math.atan2(-u[1], -u[0])
        if wf[0] < 0 or wf[1] < 0:
            gw = abs(v[0]) ** 2 / M[0, 0]
            gf = abs(v[1]) ** 2 / M[1, 1]
            if gw >= gf:
                wf = np.array([abs(v[0]) / M[0, 0], 0.0])
                phi = math.atan2(v[0].imag, v[0].real)
            else:
                wf = np.array([0.0, abs(v[1]) / M[1, 1]])
                phi = math.atan2(v[1].imag, v[1].real)
        return float(max(0.0, wf[0])), float(max(0.0, wf[1])), float(phi)

    w0, f0_a, phi0 = init_wf_phi(psi_init, r2_init)

    def resid(p):
        w, f, phi, psi, r2 = p
        pred = np.exp(1j * phi) * (w + f * c_te) * np.exp((1j * 2.0 * np.pi * psi - r2) * te_sec)
        diff = y - pred
        return np.concatenate([diff.real, diff.imag])

    lo = [0.0, 0.0, -2.0 * np.pi, psi_bounds[0], 0.0]
    hi = [1e3, 1e3, 2.0 * np.pi, psi_bounds[1], r2_max]
    x0 = [
        min(hi[0], max(lo[0], w0)),
        min(hi[1], max(lo[1], f0_a)),
        min(hi[2], max(lo[2], phi0)),
        min(hi[3], max(lo[3], psi_init)),
        min(hi[4], max(lo[4], r2_init)),
    ]
    sol = least_squares(resid, x0, bounds=(lo, hi), ftol=1e-12, xtol=1e-12, gtol=1e-12, max_nfev=300)
    w, f, phi, psi, r2 = sol.x

    z = y * np.exp(-1j * 2.0 * np.pi * psi * te_sec)
    dec = np.exp(-r2 * te_sec)
    B = np.column_stack([dec, c_te * dec])
    M = np.real(B.conj().T @ B)
    v = B.conj().T @ z
    wf_s = np.linalg.solve(M, np.cos(phi) * v.real + np.sin(phi) * v.imag)
    sum_s = wf_s[0] + wf_s[1]
    abs_s = abs(wf_s[0]) + abs(wf_s[1])
    if abs(sum_s) >= 0.5 * abs_s and abs_s > 0:
        ff_signed = float(np.clip(100.0 * wf_s[1] / sum_s, -10.0, 110.0))
    else:
        ff_signed = float(100.0 * f / max(w + f, 1e-30))
    return {
        "ff_signed": ff_signed,
        "r2": float(r2),
        "psi": float(psi),
    }


def scipy_fit_mag_voxel(y_mag, te_sec, c_te, eta_bounds, r2_max=300.0):
    """Independent SciPy TRF least_squares fit of |S(t)| = S0 * exp(-R2* t) * |(1-eta) + eta*c(t)|."""
    s_max = float(np.max(y_mag))
    if s_max <= 0:
        return None
    y = y_mag / s_max

    etas = np.linspace(eta_bounds[0], eta_bounds[1], 26)
    r2s = np.linspace(0.0, r2_max, 13)
    best_sse = np.inf
    best_seed = (etas[0], 30.0, 1.0)
    for eta in etas:
        mod = np.abs((1.0 - eta) + eta * c_te)
        for r2 in r2s:
            g = np.exp(-r2 * te_sec) * mod
            gg = float(np.dot(g, g))
            s0 = max(0.0, float(np.dot(y, g)) / max(gg, 1e-30))
            sse = float(np.sum((y - s0 * g) ** 2))
            if sse < best_sse:
                best_sse = sse
                best_seed = (float(eta), float(r2), s0)

    def resid(p):
        eta, r2, s0 = p
        pred = s0 * np.exp(-r2 * te_sec) * np.abs((1.0 - eta) + eta * c_te)
        return y - pred

    sol = least_squares(
        resid,
        list(best_seed),
        bounds=([eta_bounds[0], 0.0, 0.0], [eta_bounds[1], r2_max, 1e3]),
        ftol=1e-12,
        xtol=1e-12,
        gtol=1e-12,
        max_nfev=300,
    )
    eta, r2, s0 = sol.x
    sse = float(np.sum(sol.fun ** 2))
    return {"ff": float(100.0 * eta), "r2": float(r2), "sse": sse}


def run_js_engine(payload_path, output_path):
    script = """
import { readFileSync, writeFileSync } from 'node:fs';
import { analyzeDixonFat } from './packages/dixon-fat/src/index.js';

const cfg = JSON.parse(readFileSync(process.argv[1], 'utf8'));

function loadBin(path) {
  const b = readFileSync(path);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

const primary = loadBin(cfg.primaryPath);
const secondary = cfg.secondaryPath ? loadBin(cfg.secondaryPath) : null;
const res = analyzeDixonFat({
  ...cfg.params,
  primaryData: primary,
  secondaryData: secondary,
});

const out = {
  mode: res.mode,
  wholeSummary: res.wholeSummary,
  diagnostics: { ...res.diagnostics, dephasing: undefined },
};
if (cfg.dumpMapsDir) {
  writeFileSync(cfg.dumpMapsDir + '/ff.bin', Buffer.from(res.maps.fatFractionMap.buffer));
  writeFileSync(cfg.dumpMapsDir + '/valid.bin', Buffer.from(res.maps.validMask.buffer));
  if (res.maps.r2StarMap) writeFileSync(cfg.dumpMapsDir + '/r2.bin', Buffer.from(res.maps.r2StarMap.buffer));
  if (res.maps.offResonanceMap) writeFileSync(cfg.dumpMapsDir + '/psi.bin', Buffer.from(res.maps.offResonanceMap.buffer));
  if (res.maps.waterMap) writeFileSync(cfg.dumpMapsDir + '/water.bin', Buffer.from(res.maps.waterMap.buffer));
  if (res.maps.fatMap) writeFileSync(cfg.dumpMapsDir + '/fat.bin', Buffer.from(res.maps.fatMap.buffer));
}
writeFileSync(process.argv[2], JSON.stringify(out));
"""
    subprocess.run(
        ["node", "--input-type=module", "-e", script, str(payload_path), str(output_path)],
        cwd=REPO_ROOT,
        check=True,
    )
    return json.loads(Path(output_path).read_text())


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_example_files(cache_dir: Path):
    cache_dir.mkdir(parents=True, exist_ok=True)
    paths = {}
    for fn, expected_hash in EXPECTED_SHA256.items():
        dest = cache_dir / fn
        if not dest.exists() or sha256_file(dest) != expected_hash:
            urllib.request.urlretrieve(f"{HF_BASE}/{fn}", dest)
            actual = sha256_file(dest)
            assert actual == expected_hash, f"SHA-256 mismatch for {fn}: {actual} != {expected_hash}"
        paths[fn] = dest
    return paths


def main():
    tmp_root = Path(os.environ.get("TMPDIR", tempfile.gettempdir())) / "dixon-fat-verify"
    tmp_root.mkdir(parents=True, exist_ok=True)

    f0 = 123.251
    te_ms = np.array([1.34, 3.32, 5.30, 7.28, 9.26, 11.24], dtype=np.float64)
    te_sec = te_ms * 1e-3
    c_te = fat_dephasing(te_sec, f0, sign=1)

    print("=== Suite 1: Synthetic Multi-Echo Complex & Magnitude Ground Truth vs Independent SciPy ===")
    rng = np.random.default_rng(20261215)
    cases = [
        (1000, 0, 20, -110, 0.3),
        (950, 50, 35, 15, -1.1),
        (850, 150, 55, 75, 2.0),
        (600, 400, 80, -45, -2.4),
        (500, 500, 100, 30, 0.8),
        (250, 750, 120, 140, -0.6),
        (100, 900, 45, -25, 1.5),
        (0, 1000, 160, 65, -0.2),
        (900, 100, 40, 20, 0.5),
        (300, 700, 70, -35, -1.4),
        (150, 850, 95, 50, 1.2),
        (750, 250, 30, -80, -0.9),
    ]
    N_syn = len(cases)
    E = len(te_sec)
    mag_syn = np.zeros((E, N_syn), dtype=np.float32)
    ph_syn = np.zeros((E, N_syn), dtype=np.float32)
    for i, (w, f, r2, psi, phi0) in enumerate(cases):
        s = np.exp(1j * phi0) * (w + f * c_te) * np.exp((1j * 2 * np.pi * psi - r2) * te_sec)
        if i >= 8:
            sigma = 1000.0 / 30.0
            s = s + sigma * (rng.standard_normal(E) + 1j * rng.standard_normal(E))
        mag_syn[:, i] = np.abs(s).astype(np.float32)
        ph_syn[:, i] = np.angle(s).astype(np.float32)

    s1_dir = tmp_root / "suite1"
    s1_dir.mkdir(exist_ok=True)
    mag_syn.ravel(order="C").tofile(s1_dir / "mag.bin")
    ph_syn.ravel(order="C").tofile(s1_dir / "ph.bin")

    cfg_c = {
        "primaryPath": str(s1_dir / "mag.bin"),
        "secondaryPath": str(s1_dir / "ph.bin"),
        "dumpMapsDir": str(s1_dir),
        "params": {
            "mode": "multi-echo-complex",
            "dims": [N_syn, 1, 1],
            "expectedFrames": E,
            "echoTimesMs": ", ".join(f"{x:.2f}" for x in te_ms),
            "imagingFrequencyMHz": f0,
            "fatSpectrum": "ismrm-6peak",
            "phaseSign": "+1",
            "phaseUnits": "radians",
            "complexEstimator": "signed-unbiased",
            "spatialSmoothness": 0,
            "maskThresholdPct": 1,
        },
    }
    (s1_dir / "cfg_c.json").write_text(json.dumps(cfg_c))
    run_js_engine(s1_dir / "cfg_c.json", s1_dir / "out_c.json")
    js_ff = np.fromfile(s1_dir / "ff.bin", dtype=np.float32)
    js_r2 = np.fromfile(s1_dir / "r2.bin", dtype=np.float32)
    js_psi = np.fromfile(s1_dir / "psi.bin", dtype=np.float32)
    js_val = np.fromfile(s1_dir / "valid.bin", dtype=np.uint8)

    d_ff, d_r2, d_psi = [], [], []
    for i, (w, f, r2, psi, phi0) in enumerate(cases):
        y_in = mag_syn[:, i].astype(np.float64) * np.exp(1j * ph_syn[:, i].astype(np.float64))
        sp = scipy_fit_complex_voxel(y_in, te_sec, c_te, psi, r2, (-300.0, 300.0), 300.0)
        assert js_val[i] == 1
        d_ff.append(abs(float(js_ff[i]) - sp["ff_signed"]))
        d_r2.append(abs(float(js_r2[i]) - sp["r2"]))
        d_psi.append(abs(float(js_psi[i]) - sp["psi"]))

    print(
        f"  Complex (12 cases, 8 noiseless + 4 SNR=30): valid={int(js_val.sum())}/{N_syn} "
        f"| max |dFF|={max(d_ff):.5f}% | max |dR2*|={max(d_r2):.4f} s^-1 | max |dPsi|={max(d_psi):.4f} Hz"
    )
    assert max(d_ff) < 0.05 and max(d_r2) < 0.25 and max(d_psi) < 0.15

    s1m_dir = tmp_root / "suite1_mag"
    s1m_dir.mkdir(exist_ok=True)
    mag_syn[:, :8].ravel(order="C").tofile(s1m_dir / "mag.bin")
    cfg_m = {
        "primaryPath": str(s1m_dir / "mag.bin"),
        "dumpMapsDir": str(s1m_dir),
        "params": {
            "mode": "multi-echo-mag",
            "dims": [8, 1, 1],
            "expectedFrames": E,
            "echoTimesMs": ", ".join(f"{x:.2f}" for x in te_ms),
            "imagingFrequencyMHz": f0,
            "fatSpectrum": "ismrm-6peak",
            "fatDominance": "full-range",
            "maskThresholdPct": 1,
        },
    }
    (s1m_dir / "cfg_m.json").write_text(json.dumps(cfg_m))
    run_js_engine(s1m_dir / "cfg_m.json", s1m_dir / "out_m.json")
    js_mff = np.fromfile(s1m_dir / "ff.bin", dtype=np.float32)
    js_mr2 = np.fromfile(s1m_dir / "r2.bin", dtype=np.float32)
    js_mval = np.fromfile(s1m_dir / "valid.bin", dtype=np.uint8)
    dm_ff, dm_r2 = [], []
    for i in range(8):
        y_m = mag_syn[:, i].astype(np.float64)
        w_sp = scipy_fit_mag_voxel(y_m, te_sec, c_te, (0.0, 0.5))
        f_sp = scipy_fit_mag_voxel(y_m, te_sec, c_te, (0.5, 1.0))
        sp = w_sp if w_sp["sse"] <= f_sp["sse"] else f_sp
        assert js_mval[i] == 1
        dm_ff.append(abs(float(js_mff[i]) - sp["ff"]))
        dm_r2.append(abs(float(js_mr2[i]) - sp["r2"]))
    print(
        f"  Magnitude full-range (8 noiseless cases): valid={int(js_mval.sum())}/8 "
        f"| max |dFF|={max(dm_ff):.5f}% | max |dR2*|={max(dm_r2):.4f} s^-1"
    )
    assert max(dm_ff) < 0.05 and max(dm_r2) < 0.25

    print("\n=== Suite 2: Real 3T Human Knee 6-Echo GRE (Rossi et al. 2023, V7/MEGRE, 84x80x32x6, SHA-256 verified) ===")
    ex_paths = ensure_example_files(tmp_root / "example_cache")
    mag_nii = nib.load(ex_paths["knee_megre6_mag.nii.gz"]).get_fdata().astype(np.float32)
    ph_nii = nib.load(ex_paths["knee_megre6_phase.nii.gz"]).get_fdata().astype(np.float32)
    nx, ny, nz, ne = mag_nii.shape
    mag_js = np.transpose(mag_nii, (3, 2, 1, 0)).reshape(ne, -1).astype(np.float32)
    ph_js = np.transpose(ph_nii, (3, 2, 1, 0)).reshape(ne, -1).astype(np.float32)

    s2_dir = tmp_root / "suite2"
    s2_dir.mkdir(exist_ok=True)
    mag_js.tofile(s2_dir / "mag.bin")
    ph_js.tofile(s2_dir / "ph.bin")

    print("  Spatial regularization lambda sweep (100% of masked voxels):")
    default_maps = {}
    for lam in [0.0, 0.005, 0.02, 0.05]:
        lam_dir = s2_dir / f"lam_{lam}"
        lam_dir.mkdir(exist_ok=True)
        cfg = {
            "primaryPath": str(s2_dir / "mag.bin"),
            "secondaryPath": str(s2_dir / "ph.bin"),
            "dumpMapsDir": str(lam_dir),
            "params": {
                "mode": "multi-echo-complex",
                "dims": [nx, ny, nz],
                "expectedFrames": ne,
                "voxelVolumeMm3": 8.0,
                "echoTimesMs": ", ".join(f"{x:.2f}" for x in te_ms),
                "imagingFrequencyMHz": f0,
                "fatSpectrum": "ismrm-6peak",
                "phaseSign": "+1",
                "phaseUnits": "radians",
                "complexEstimator": "signed-unbiased",
                "spatialSmoothness": lam,
            },
        }
        (lam_dir / "cfg.json").write_text(json.dumps(cfg))
        out = run_js_engine(lam_dir / "cfg.json", lam_dir / "out.json")
        s = out["wholeSummary"]
        d = out["diagnostics"]
        print(
            f"    lambda={lam:<5}: valid={s['validVoxels']}/{s['maskedVoxels']} ({s['validFractionPct']:.1f}%) "
            f"| FF med={s['fatFraction']['median']:.2f}% (IQR {s['fatFraction']['iqr']:.2f}) "
            f"| R2* med={s['r2Star']['median']:.1f} s^-1 | psi med={s['offResonanceHz']['median']:.1f} Hz (IQR {s['offResonanceHz']['iqr']:.1f}) "
            f"| water<30%={s['compartments']['waterDominantUnder30Pct']['fractionPct']:.1f}% "
            f"fat>70%={s['compartments']['fatDominantOver70Pct']['fractionPct']:.1f}% "
            f"| clamped={d['clampedVoxels']} sweeps={d['fineIcmSweeps']}"
        )
        if lam == 0.005:
            default_maps["ff"] = np.fromfile(lam_dir / "ff.bin", dtype=np.float32)
            default_maps["r2"] = np.fromfile(lam_dir / "r2.bin", dtype=np.float32)
            default_maps["psi"] = np.fromfile(lam_dir / "psi.bin", dtype=np.float32)
            default_maps["valid"] = np.fromfile(lam_dir / "valid.bin", dtype=np.uint8)
            default_maps["water"] = np.fromfile(lam_dir / "water.bin", dtype=np.float32)
            default_maps["fat"] = np.fromfile(lam_dir / "fat.bin", dtype=np.float32)

    valid_idx = np.where(default_maps["valid"] == 1)[0]
    ff_v = default_maps["ff"][valid_idx]
    w_pool = valid_idx[ff_v < 30]
    m_pool = valid_idx[(ff_v >= 30) & (ff_v <= 70)]
    f_pool = valid_idx[ff_v > 70]
    sample_idx = np.concatenate([
        w_pool[np.linspace(0, len(w_pool) - 1, min(150, len(w_pool)), dtype=int)],
        m_pool[np.linspace(0, len(m_pool) - 1, min(100, len(m_pool)), dtype=int)],
        f_pool[np.linspace(0, len(f_pool) - 1, min(150, len(f_pool)), dtype=int)],
    ])
    k_dff, k_dr2, k_dpsi = [], [], []
    for idx in sample_idx:
        y_in = mag_js[:, idx].astype(np.float64) * np.exp(1j * ph_js[:, idx].astype(np.float64))
        psi0 = float(default_maps["psi"][idx])
        r20 = float(default_maps["r2"][idx])
        sp = scipy_fit_complex_voxel(
            y_in, te_sec, c_te, psi0, r20, (max(-300.0, psi0 - 25.0), min(300.0, psi0 + 25.0)), 300.0
        )
        k_dff.append(abs(float(default_maps["ff"][idx]) - sp["ff_signed"]))
        k_dr2.append(abs(float(default_maps["r2"][idx]) - sp["r2"]))
        k_dpsi.append(abs(float(default_maps["psi"][idx]) - sp["psi"]))

    print(
        f"  Complex SciPy local-optimum parity ({len(sample_idx)} stratified knee voxels, W/M/F): "
        f"|dFF| med={np.median(k_dff):.5f}% p95={np.percentile(k_dff, 95):.4f}% "
        f"| |dR2*| med={np.median(k_dr2):.4f} p95={np.percentile(k_dr2, 95):.3f} s^-1 "
        f"| |dPsi| med={np.median(k_dpsi):.4f} p95={np.percentile(k_dpsi, 95):.3f} Hz"
    )
    assert np.median(k_dff) < 0.01 and np.percentile(k_dff, 95) < 0.25
    assert np.median(k_dr2) < 0.05 and np.percentile(k_dr2, 95) < 0.5
    assert np.median(k_dpsi) < 0.05 and np.percentile(k_dpsi, 95) < 0.25

    # Suite 2b: Real-knee magnitude-only full-range parity (specifically includes eta=0 and eta=100 bound faces!)
    s2m_dir = tmp_root / "suite2_mag"
    s2m_dir.mkdir(exist_ok=True)
    cfg_km = {
        "primaryPath": str(s2_dir / "mag.bin"),
        "dumpMapsDir": str(s2m_dir),
        "params": {
            "mode": "multi-echo-mag",
            "dims": [nx, ny, nz],
            "expectedFrames": ne,
            "echoTimesMs": ", ".join(f"{x:.2f}" for x in te_ms),
            "imagingFrequencyMHz": f0,
            "fatSpectrum": "ismrm-6peak",
            "fatDominance": "full-range",
        },
    }
    (s2m_dir / "cfg_km.json").write_text(json.dumps(cfg_km))
    out_km = run_js_engine(s2m_dir / "cfg_km.json", s2m_dir / "out_km.json")
    km_ff = np.fromfile(s2m_dir / "ff.bin", dtype=np.float32)
    km_r2 = np.fromfile(s2m_dir / "r2.bin", dtype=np.float32)
    km_val = np.fromfile(s2m_dir / "valid.bin", dtype=np.uint8)
    km_valid_idx = np.where(km_val == 1)[0]
    bound_pool = km_valid_idx[(km_ff[km_valid_idx] <= 0.1) | (km_ff[km_valid_idx] >= 99.9)]
    int_pool = km_valid_idx[(km_ff[km_valid_idx] > 0.1) & (km_ff[km_valid_idx] < 99.9)]
    km_sample = np.concatenate([
        bound_pool[np.linspace(0, len(bound_pool) - 1, min(150, len(bound_pool)), dtype=int)],
        int_pool[np.linspace(0, len(int_pool) - 1, min(150, len(int_pool)), dtype=int)],
    ])
    km_dff, km_dr2 = [], []
    for idx in km_sample:
        y_m = mag_js[:, idx].astype(np.float64)
        # Compare within the same winning branch (water [0,0.5] vs fat [0.5,1.0]) so bound R2* optimality is tested cleanly
        bounds = (0.0, 0.5) if km_ff[idx] <= 50.0 else (0.5, 1.0)
        sp = scipy_fit_mag_voxel(y_m, te_sec, c_te, bounds)
        km_dff.append(abs(float(km_ff[idx]) - sp["ff"]))
        km_dr2.append(abs(float(km_r2[idx]) - sp["r2"]))
    print(
        f"  Magnitude full-range SciPy parity ({len(km_sample)} knee voxels incl. 150 bound faces, "
        f"unconverged={out_km['diagnostics']['unconvergedVoxels']}/{out_km['diagnostics']['maskedVoxels']}): "
        f"|dFF| med={np.median(km_dff):.5f}% p95={np.percentile(km_dff, 95):.4f}% "
        f"| |dR2*| med={np.median(km_dr2):.4f} p95={np.percentile(km_dr2, 95):.3f} s^-1"
    )
    assert np.median(km_dff) < 0.05 and np.median(km_dr2) < 0.1

    print("\n=== Suite 3: Dixon Water/Fat Pair Exact Arithmetic Parity ===")
    s3_dir = tmp_root / "suite3"
    s3_dir.mkdir(exist_ok=True)
    w_in = default_maps["water"].astype(np.float32)
    f_in = default_maps["fat"].astype(np.float32)
    w_in.tofile(s3_dir / "w.bin")
    f_in.tofile(s3_dir / "f.bin")
    cfg_p = {
        "primaryPath": str(s3_dir / "w.bin"),
        "secondaryPath": str(s3_dir / "f.bin"),
        "dumpMapsDir": str(s3_dir),
        "params": {
            "mode": "dixon-pair",
            "dims": [nx, ny, nz],
            "expectedFrames": 1,
            "maskThresholdPct": 5,
        },
    }
    (s3_dir / "cfg_p.json").write_text(json.dumps(cfg_p))
    run_js_engine(s3_dir / "cfg_p.json", s3_dir / "out_p.json")
    js_pff = np.fromfile(s3_dir / "ff.bin", dtype=np.float32)
    js_pval = np.fromfile(s3_dir / "valid.bin", dtype=np.uint8)
    mask_p = js_pval == 1
    ref_pff = 100.0 * f_in[mask_p].astype(np.float64) / (w_in[mask_p].astype(np.float64) + f_in[mask_p].astype(np.float64))
    max_pdiff = float(np.max(np.abs(js_pff[mask_p].astype(np.float64) - ref_pff)))
    print(f"  Dixon pair ({int(mask_p.sum())} valid voxels): max |dSFF|={max_pdiff:.2e}%")
    assert max_pdiff < 1e-4

    print("\nALL DIXON-FAT REFERENCE VERIFICATION SUITES PASSED!")


if __name__ == "__main__":
    main()
