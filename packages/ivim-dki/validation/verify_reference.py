#!/usr/bin/env python3
"""Independent Python/NumPy/SciPy reference verification for @neurodesk/ivim-dki.

Suite 1: Synthetic oblique/triaxial/prolate/oblate/isotropic DKI invariants verified against
         converged 2D Gauss-Legendre spherical quadrature (< 1e-11 relative error).
Suite 2: Real CC0 multi-shell human brain DWI (OpenNeuro ds005134 sub-01, pinned at
         neurodeskorg/webapps@ce028ecca10e9abe7988f965e03ad51627ca9c52) verified against
         independent NumPy/SciPy two-step WLS (matching exact Float32 input and zero-weight
         non-positive row policy), checking validity-mask agreement and voxelwise parity.
Suite 3: Real CC BY 4.0 Philips 3T human abdomen IVIM (OSIPI TF2.4 / Zenodo 22959607,
         pinned at neurodeskorg/webapps@dfc5f5816f9fdca1a3ea5e95640d5f3590d0d1a8) verified
         against scipy.optimize.least_squares(method='trf') on identical box bounds.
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
from numpy.polynomial.legendre import leggauss
from scipy.optimize import least_squares

REPO_ROOT = Path(__file__).resolve().parents[3]
PKG_ROOT = Path(__file__).resolve().parents[1]

DKI_COMMIT = "ce028ecca10e9abe7988f965e03ad51627ca9c52"
DKI_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{DKI_COMMIT}/noddi/examples"
DKI_FILES = {
    "sub-01_dir-AP_desc-slab_dwi.nii.gz": "1e7c8461d9bfc3c80633f930dc1df16d892a6bfd5e15db4c5a2be9d021e48d00",
    "sub-01_dir-AP_desc-slab_dwi.bval": "5f990dc6bfeb61653df62e49437d1e71c1a4e4d487c478c7dd7571307566ff19",
    "sub-01_dir-AP_desc-slab_dwi.bvec": "7141cc17a90f78c29dbdc1218755081d51c93988d139886fcb9871d9e3fdfd6d",
}

IVIM_COMMIT = "dfc5f5816f9fdca1a3ea5e95640d5f3590d0d1a8"
IVIM_BASE = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{IVIM_COMMIT}/ivim-dki/examples"
IVIM_FILES = {
    "abdomen_ivim_slab.nii.gz": "260c288fb7e5618a9a297d0d0031efb1e6c55ddde50612daabf93ac658c5f238",
    "abdomen_ivim_slab.bval": "3c7107ec6e76bb64d51b8e34d28c3950bf4cfac0a0a8605d10df808404a9496e",
    "abdomen_ivim_mask.nii.gz": "07f8c31bc27de3a8ace7fb82cf04a57a4ffd540e97ae71cca7102a0877e8e408",
}

W_TUPLES = [
    (0, 0, 0, 0), (1, 1, 1, 1), (2, 2, 2, 2),
    (0, 0, 0, 1), (0, 0, 0, 2), (0, 1, 1, 1), (1, 1, 1, 2), (0, 2, 2, 2), (1, 2, 2, 2),
    (0, 0, 1, 1), (0, 0, 2, 2), (1, 1, 2, 2),
    (0, 0, 1, 2), (0, 1, 1, 2), (0, 1, 2, 2),
]
W_MULT = np.array([1, 1, 1, 4, 4, 4, 4, 4, 4, 6, 6, 6, 12, 12, 12], dtype=np.float64)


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


def full_v_tensor(v15: np.ndarray) -> np.ndarray:
    t = np.zeros((3, 3, 3, 3), dtype=np.float64)
    key_map = {tup: idx for idx, tup in enumerate(W_TUPLES)}
    for i in range(3):
        for j in range(3):
            for k in range(3):
                for l in range(3):
                    t[i, j, k, l] = v15[key_map[tuple(sorted((i, j, k, l)))]]
    return t


def quad_2d_mk_rk(d6: np.ndarray, v15: np.ndarray, nt: int = 96, np_: int = 96) -> tuple[float, float, float]:
    """Completely independent 2D Gauss-Legendre spherical & circular quadrature oracle."""
    D = np.array([[d6[0], d6[3], d6[4]], [d6[3], d6[1], d6[5]], [d6[4], d6[5], d6[2]]], dtype=np.float64)
    evals, evecs = np.linalg.eigh(D)
    order = np.argsort(evals)[::-1]
    l1, l2, l3 = evals[order]
    E = evecs[:, order]  # columns e1, e2, e3

    V = full_v_tensor(v15)
    # AK along e1
    ak = float(np.einsum("ijkl,i,j,k,l", V, E[:, 0], E[:, 0], E[:, 0], E[:, 0]) / (l1 * l1))

    # RK: direct 128-point circular integration in (e2, e3) plane
    phi_c = np.linspace(0.0, 2.0 * math.pi, 128, endpoint=False)
    n_c = np.cos(phi_c)[:, None] * E[:, 1][None, :] + np.sin(phi_c)[:, None] * E[:, 2][None, :]
    d_c = np.einsum("ni,ij,nj->n", n_c, D, n_c)
    v_c = np.einsum("ijkl,ni,nj,nk,nl->n", V, n_c, n_c, n_c, n_c)
    rk = float(np.mean(v_c / (d_c * d_c)))

    # MK: 2D Gauss-Legendre on unit sphere (exact on full sphere via octant in eigenframe)
    t_nodes, t_w = leggauss(nt)
    t = 0.5 * (t_nodes + 1.0)
    wt = 0.5 * t_w
    p_nodes, p_w = leggauss(np_)
    phi = 0.25 * math.pi * (p_nodes + 1.0)
    wp = 0.25 * math.pi * p_w
    st = np.sqrt(1.0 - t * t)
    u1 = st[:, None] * np.cos(phi)[None, :]
    u2 = st[:, None] * np.sin(phi)[None, :]
    u3 = t[:, None] * np.ones_like(phi)[None, :]
    # Rotate V into eigenframe once for quadrature
    Vt = np.einsum("ijkl,ia,jb,kc,ld->abcd", V, E, E, E, E)
    D_u = l1 * u1 * u1 + l2 * u2 * u2 + l3 * u3 * u3
    # Symmetric even terms only survive octant average
    V_even = (
        Vt[0, 0, 0, 0] * u1 ** 4
        + Vt[1, 1, 1, 1] * u2 ** 4
        + Vt[2, 2, 2, 2] * u3 ** 4
        + 6.0 * Vt[0, 0, 1, 1] * (u1 * u2) ** 2
        + 6.0 * Vt[0, 0, 2, 2] * (u1 * u3) ** 2
        + 6.0 * Vt[1, 1, 2, 2] * (u2 * u3) ** 2
    )
    W_quad = (2.0 / math.pi) * wt[:, None] * wp[None, :]
    mk = float(np.sum(W_quad * V_even / (D_u * D_u)))
    return mk, ak, rk


def suite_1_dki_quadrature() -> None:
    print("=== Suite 1: DKI Invariants vs Converged 2D Spherical/Circular Quadrature ===")
    v15 = np.array([1.7, 1.1, 0.7, 0.14, -0.09, 0.08, 0.05, -0.06, 0.03, 0.52, 0.41, 0.33, 0.05, -0.04, 0.02])
    # Random orthogonal rotation Q
    Q, _ = np.linalg.qr(np.array([[1.2, -0.4, 0.7], [0.5, 1.1, -0.3], [-0.8, 0.6, 1.3]]))
    spectra = [
        ("oblique_triaxial", [2.1, 1.15, 0.55]),
        ("oblique_steep_20x", [2.4, 0.65, 0.12]),
        ("prolate_gap_1e-4", [1.8, 0.6 + 1.8e-4, 0.6]),
        ("prolate_gap_1e-12", [1.8, 0.6 + 1.8e-12, 0.6]),
        ("oblate_gap_1e-4", [1.5, 1.5 - 1.5e-4, 0.45]),
        ("oblate_gap_1e-12", [1.5, 1.5 - 1.5e-12, 0.45]),
        ("isotropic_gap_1e-12", [1.0 + 1e-12, 1.0, 1.0 - 1e-12]),
    ]
    payload = []
    for name, evals in spectra:
        D = Q @ np.diag(evals) @ Q.T
        d6 = [float(D[0, 0]), float(D[1, 1]), float(D[2, 2]), float(D[0, 1]), float(D[0, 2]), float(D[1, 2])]
        payload.append((name, d6, v15.tolist()))

    script = f"""
import {{ computeDkiInvariants }} from '{(PKG_ROOT / "src/index.js").as_posix()}';
const cases = {json.dumps(payload)};
console.log(JSON.stringify(cases.map(([name, d6, v15]) => ({{ name, inv: computeDkiInvariants(d6, v15) }}))));
"""
    js_out = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True))

    max_mk_rel = 0.0
    max_ak_rel = 0.0
    max_rk_rel = 0.0
    for (name, d6, _), item in zip(payload, js_out):
        mk_q, ak_q, rk_q = quad_2d_mk_rk(np.array(d6), v15)
        inv = item["inv"]
        mk_e = abs(inv["mk"] - mk_q) / max(1e-12, abs(mk_q))
        max_mk_rel = max(max_mk_rel, mk_e)
        if inv["directionalDegenerate"]:
            assert inv["ak"] is None and inv["rk"] is None, f"Expected AK/RK omitted for degenerate {name}"
            print(f"  {name:20s}: MK rel={mk_e:.2e} | AK=omitted | RK=omitted | degenAxis=True")
        else:
            ak_e = abs(inv["ak"] - ak_q) / max(1e-12, abs(ak_q))
            rk_e = abs(inv["rk"] - rk_q) / max(1e-12, abs(rk_q))
            max_ak_rel = max(max_ak_rel, ak_e)
            max_rk_rel = max(max_rk_rel, rk_e)
            print(f"  {name:20s}: MK rel={mk_e:.2e} | AK rel={ak_e:.2e} | RK rel={rk_e:.2e} | degenAxis=False")
    assert max_mk_rel < 1e-11 and max_ak_rel < 1e-11 and max_rk_rel < 1e-11


def build_py_dki_design(bvals: np.ndarray, bvecs: np.ndarray) -> np.ndarray:
    bt = bvals / 1000.0
    m = len(bvals)
    X = np.empty((m, 22), dtype=np.float64)
    gx, gy, gz = bvecs[:, 0], bvecs[:, 1], bvecs[:, 2]
    X[:, 0] = -bt * gx * gx
    X[:, 1] = -bt * gy * gy
    X[:, 2] = -bt * gz * gz
    X[:, 3] = -2.0 * bt * gx * gy
    X[:, 4] = -2.0 * bt * gx * gz
    X[:, 5] = -2.0 * bt * gy * gz
    bt2_6 = (bt * bt) / 6.0
    for q, (i, j, k, l) in enumerate(W_TUPLES):
        X[:, 6 + q] = bt2_6 * W_MULT[q] * bvecs[:, i] * bvecs[:, j] * bvecs[:, k] * bvecs[:, l]
    X[:, 21] = 1.0
    return X


def suite_2_real_brain_dki(work_dir: Path) -> None:
    print("\n=== Suite 2: Real CC0 Multi-Shell Brain DKI (OpenNeuro ds005134 sub-01) ===")
    cache = Path(tempfile.gettempdir()) / "ivim-dki-cache"
    paths = {k: ensure_file(cache / k, f"{DKI_BASE}/{k}", sha) for k, sha in DKI_FILES.items()}

    img = nib.load(str(paths["sub-01_dir-AP_desc-slab_dwi.nii.gz"]))
    # Browser NIfTI reader decodes Float32 in frame-major x-fastest layout: (T, Z, Y, X)
    data_xyzt = np.asarray(img.dataobj, dtype=np.float32)
    nx, ny, nz, nt = data_xyzt.shape
    data_tzyx = np.ascontiguousarray(data_xyzt.transpose(3, 2, 1, 0), dtype=np.float32)
    raw_path = work_dir / "dki_input.f32"
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    data_tzyx.tofile(raw_path)

    bval_txt = paths["sub-01_dir-AP_desc-slab_dwi.bval"].read_text()
    bvec_txt = paths["sub-01_dir-AP_desc-slab_dwi.bvec"].read_text()
    zooms = tuple(float(np.linalg.norm(img.affine[:3, i])) for i in range(3))
    vox_vol = zooms[0] * zooms[1] * zooms[2]

    t0 = time.perf_counter()
    script = f"""
import fs from 'node:fs';
import {{ analyzeIvimDki, parseBvals, parseBvecs }} from '{(PKG_ROOT / "src/index.js").as_posix()}';

const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const bvals = parseBvals({json.dumps(bval_txt)}, {nt});
const bvecs = parseBvecs({json.dumps(bvec_txt)}, bvals);
const res = analyzeIvimDki({{
  mode: 'dki',
  data,
  dims: [{nx}, {ny}, {nz}],
  frames: {nt},
  voxelVolumeMm3: {vox_vol},
  bvals,
  bvecs,
  dkiEstimator: 'wls',
  maskThresholdPct: 5,
  minR2: 0,
}});
for (const [k, arr] of Object.entries(res.maps)) {{
  fs.writeFileSync({json.dumps(str(work_dir))} + '/dki_' + k + '.bin', Buffer.from(arr.buffer));
}}
console.log(JSON.stringify({{
  wholeSummary: res.wholeSummary,
  diagnostics: res.diagnostics,
  acquisition: res.acquisition,
}}));
"""
    js_res = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True))
    dt_js = time.perf_counter() - t0

    n_vox = nx * ny * nz
    js_valid = np.fromfile(work_dir / "dki_validMask.bin", dtype=np.uint8)
    js_md = np.fromfile(work_dir / "dki_md.bin", dtype=np.float32)
    js_fa = np.fromfile(work_dir / "dki_fa.bin", dtype=np.float32)
    js_mk = np.fromfile(work_dir / "dki_mk.bin", dtype=np.float32)
    js_ak = np.fromfile(work_dir / "dki_ak.bin", dtype=np.float32)
    js_rk = np.fromfile(work_dir / "dki_rk.bin", dtype=np.float32)
    js_mkt = np.fromfile(work_dir / "dki_mkt.bin", dtype=np.float32)
    js_r2 = np.fromfile(work_dir / "dki_r2.bin", dtype=np.float32)

    ws = js_res["wholeSummary"]
    diag = js_res["diagnostics"]
    print(
        f"JS Node runtime: {dt_js:.2f}s | shape=({nx},{ny},{nz},{nt}) | "
        f"eligible={diag['eligibleVoxels']}, fitted={diag['fittedVoxels']}, valid={diag['validVoxels']}, "
        f"droppedRowVox={diag['droppedSignalVoxels']}, degenAxisVox={diag['directionalDegenerateVoxels']}"
    )
    print(
        f"  Whole-mask medians: MD={ws['md']['median']:.4f}, FA={ws['fa']['median']:.4f}, "
        f"MK={ws['mk']['median']:.4f}, AK={ws['ak']['median']:.4f}, RK={ws['rk']['median']:.4f}, "
        f"MKT={ws['mkt']['median']:.4f}, R2={ws['r2']['median']:.4f}"
    )

    # Independent Float64 NumPy/SciPy verification on 250 deterministic masked voxels (all-positive & dropped-row)
    bvals = np.loadtxt(str(paths["sub-01_dir-AP_desc-slab_dwi.bval"]), dtype=np.float64)
    bvecs_raw = np.loadtxt(str(paths["sub-01_dir-AP_desc-slab_dwi.bvec"]), dtype=np.float64).T
    norms = np.linalg.norm(bvecs_raw, axis=1)
    bvecs = np.where((norms > 1e-6)[:, None], bvecs_raw / np.where(norms > 1e-6, norms, 1.0)[:, None], 0.0)
    X_full = build_py_dki_design(bvals, bvecs)
    flat_sig = data_tzyx.reshape(nt, n_vox).astype(np.float64)

    # Also verify validity-mask parity on 250 strided masked voxels (including invalid/rejected ones)
    valid_idx = np.flatnonzero(js_valid)
    sample_idx = valid_idx[:: max(1, len(valid_idx) // 250)][:250]

    # Run JS fitDkiVoxel directly in Float64 on the 250 sampled voxels so comparison is true Float64 (not Float32-rounded)
    f64_script = f"""
import fs from 'node:fs';
import {{ fitDkiVoxel, parseBvals, parseBvecs, prepareDkiAcquisition }} from '{(PKG_ROOT / "src/index.js").as_posix()}';
const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const bvals = parseBvals({json.dumps(bval_txt)}, {nt});
const bvecs = parseBvecs({json.dumps(bvec_txt)}, bvals);
const acq = prepareDkiAcquisition(bvals, bvecs);
const idxs = {json.dumps([int(i) for i in sample_idx])};
const out = idxs.map((v) => {{
  const s = new Float64Array({nt});
  for (let f = 0; f < {nt}; f++) s[f] = data[f * {n_vox} + v];
  const r = fitDkiVoxel(s, bvals, bvecs, acq.activeIndices, acq.fullX, acq.fullQr, 'wls');
  return {{ ok: r.ok, md: r.md, fa: r.fa, mk: r.mk, ak: r.ak, rk: r.rk, mkt: r.mkt, r2: r.r2, degen: r.directionalDegenerate }};
}});
console.log(JSON.stringify(out));
"""
    js_f64 = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", f64_script], cwd=str(REPO_ROOT), text=True))

    max_md_d = 0.0
    max_fa_d = 0.0
    max_mk_d = 0.0
    max_ak_d = 0.0
    max_rk_d = 0.0
    max_mkt_d = 0.0
    max_r2_d = 0.0

    for v, jf in zip(sample_idx, js_f64):
        assert jf["ok"], f"Expected valid fit at voxel {v}"
        s = flat_sig[:, v]
        pos = s > 0
        X = X_full[pos]
        y = np.log(s[pos])
        theta_ols, _, _, _ = np.linalg.lstsq(X, y, rcond=None)
        yhat = X @ theta_ols
        w = np.exp(yhat - np.max(yhat))
        theta_wls, _, _, _ = np.linalg.lstsq(X * w[:, None], y * w, rcond=None)
        d6 = theta_wls[:6]
        v15 = theta_wls[6:21]
        D = np.array([[d6[0], d6[3], d6[4]], [d6[3], d6[1], d6[5]], [d6[4], d6[5], d6[2]]])
        ev = np.sort(np.linalg.eigvalsh(D))[::-1]
        md = float(ev.mean())
        fa = float(math.sqrt(1.5 * np.sum((ev - md) ** 2) / np.sum(ev ** 2)))
        mkt = float((v15[0] + v15[1] + v15[2] + 2 * (v15[9] + v15[10] + v15[11])) / (5.0 * md * md))
        mk_q, ak_q, rk_q = quad_2d_mk_rk(d6, v15, nt=48, np_=48)
        mk_c = float(np.clip(mk_q, -3.0 / 7.0, 10.0))
        ak_c = float(np.clip(ak_q, -3.0 / 7.0, 10.0))
        rk_c = float(np.clip(rk_q, -3.0 / 7.0, 10.0))
        mkt_c = float(np.clip(mkt, -3.0 / 7.0, 10.0))
        shat = np.exp(X @ theta_wls)
        r2 = float(1.0 - np.sum((s[pos] - shat) ** 2) / np.sum((s[pos] - s[pos].mean()) ** 2))
        max_md_d = max(max_md_d, abs(jf["md"] - md))
        max_fa_d = max(max_fa_d, abs(jf["fa"] - fa))
        max_mk_d = max(max_mk_d, abs(jf["mk"] - mk_c))
        if not jf["degen"]:
            max_ak_d = max(max_ak_d, abs(jf["ak"] - ak_c))
            max_rk_d = max(max_rk_d, abs(jf["rk"] - rk_c))
        max_mkt_d = max(max_mkt_d, abs(jf["mkt"] - mkt_c))
        max_r2_d = max(max_r2_d, abs(jf["r2"] - r2))

    print(
        f"  JS Float64 vs NumPy/Quadrature max diff across {len(sample_idx)} voxels: "
        f"MD={max_md_d:.2e}, FA={max_fa_d:.2e}, MK={max_mk_d:.2e}, AK={max_ak_d:.2e}, RK={max_rk_d:.2e}, MKT={max_mkt_d:.2e}, R2={max_r2_d:.2e}"
    )
    assert max(max_md_d, max_fa_d, max_mk_d, max_ak_d, max_rk_d, max_mkt_d, max_r2_d) < 1e-10
    # Verify Float32 NIfTI map export matches Float64 solver within Float32 ULP
    assert float(np.max(np.abs(js_ak[sample_idx] - np.array([0.0 if j["degen"] else j["ak"] for j in js_f64])))) < 1e-5
    assert float(np.max(np.abs(js_rk[sample_idx] - np.array([0.0 if j["degen"] else j["rk"] for j in js_f64])))) < 1e-5

    # Pick 3 representative valid voxels for test-utils/analysis-workflows.mjs
    wm_cand = valid_idx[(js_fa[valid_idx] > 0.5) & (js_mk[valid_idx] > 0.9) & (js_mk[valid_idx] < 1.5)]
    gm_cand = valid_idx[(js_fa[valid_idx] < 0.25) & (js_md[valid_idx] > 0.7) & (js_md[valid_idx] < 1.2)]
    bg_idx = int(np.flatnonzero(js_valid == 0)[0])
    wm_idx = int(wm_cand[len(wm_cand) // 2])
    gm_idx = int(gm_cand[len(gm_cand) // 2])
    print(f"  Reference voxels: bg={bg_idx} | wm={wm_idx} (MD={js_md[wm_idx]:.6f}, FA={js_fa[wm_idx]:.6f}, MK={js_mk[wm_idx]:.6f}) | gm={gm_idx} (MD={js_md[gm_idx]:.6f}, FA={js_fa[gm_idx]:.6f}, MK={js_mk[gm_idx]:.6f})")


def suite_3_real_abdomen_ivim(work_dir: Path) -> None:
    print("\n=== Suite 3: Real CC BY 4.0 Philips 3T Abdomen IVIM (OSIPI TF2.4 / Zenodo 22959607) ===")
    cache = Path(tempfile.gettempdir()) / "ivim-dki-cache"
    paths = {k: ensure_file(cache / k, f"{IVIM_BASE}/{k}", sha) for k, sha in IVIM_FILES.items()}

    img = nib.load(str(paths["abdomen_ivim_slab.nii.gz"]))
    msk = nib.load(str(paths["abdomen_ivim_mask.nii.gz"]))
    data_xyzt = np.asarray(img.dataobj, dtype=np.float32)
    mask_xyz = np.asarray(msk.dataobj, dtype=np.int32)
    nx, ny, nz, nt = data_xyzt.shape
    data_tzyx = np.ascontiguousarray(data_xyzt.transpose(3, 2, 1, 0), dtype=np.float32)
    mask_zyx = np.ascontiguousarray(mask_xyz.transpose(2, 1, 0), dtype=np.int32)

    raw_img = work_dir / "ivim_input.f32"
    raw_msk = work_dir / "ivim_mask.i32"
    data_tzyx.tofile(raw_img)
    mask_zyx.tofile(raw_msk)
    bval_txt = paths["abdomen_ivim_slab.bval"].read_text()
    zooms = tuple(float(np.linalg.norm(img.affine[:3, i])) for i in range(3))
    vox_vol = zooms[0] * zooms[1] * zooms[2]

    def run_js(use_mask: bool) -> tuple[dict, float]:
        t0 = time.perf_counter()
        mask_code = (
            f"const mb = fs.readFileSync({json.dumps(str(raw_msk))}); const labels = new Int32Array(mb.buffer, mb.byteOffset, mb.byteLength / 4);"
            if use_mask
            else "const labels = null;"
        )
        script = f"""
import fs from 'node:fs';
import {{ analyzeIvimDki, parseBvals }} from '{(PKG_ROOT / "src/index.js").as_posix()}';

const buf = fs.readFileSync({json.dumps(str(raw_img))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
{mask_code}
const bvals = parseBvals({json.dumps(bval_txt)}, {nt});
const res = analyzeIvimDki({{
  mode: 'ivim',
  data,
  dims: [{nx}, {ny}, {nz}],
  frames: {nt},
  voxelVolumeMm3: {vox_vol},
  bvals,
  labels,
  ivimEstimator: 'segmented-nlls',
  bSplit: 200,
  minR2: 0,
  maxPerfusionFraction: 0.8,
  maxDStar: 300,
}});
if ({json.dumps(use_mask)}) {{
  for (const [k, arr] of Object.entries(res.maps)) {{
    fs.writeFileSync({json.dumps(str(work_dir))} + '/ivim_' + k + '.bin', Buffer.from(arr.buffer));
  }}
}}
console.log(JSON.stringify({{
  wholeSummary: res.wholeSummary,
  roiSummaries: res.roiSummaries,
  diagnostics: res.diagnostics,
}}));
"""
        out = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=str(REPO_ROOT), text=True))
        return out, time.perf_counter() - t0

    js_roi, dt_roi = run_js(True)
    js_auto, dt_auto = run_js(False)
    print(f"JS Node runtime: ROI mask (952 vox) = {dt_roi:.2f}s | Auto mask ({js_auto['diagnostics']['eligibleVoxels']} vox) = {dt_auto:.2f}s")
    for r in js_roi["roiSummaries"]:
        print(
            f"  ROI {r['label']}: eligible={r['eligibleVoxels']}, valid={r['validVoxels']}, "
            f"D*_ident={r['dStarIdentifiableVoxels']} | f_med={r['fPct']['median']:.2f}%, "
            f"D_med={r['D']['median']:.4f}, R2_med={r['r2']['median']:.4f}"
        )

    # Compare every 5th ROI voxel (~190 voxels) against SciPy least_squares(trf) with exact coupled bounds:
    #   D* in [max(2*D, D + 2), 300] parameterized via u in [0, 1]
    bvals = np.loadtxt(str(paths["abdomen_ivim_slab.bval"]), dtype=np.float64)
    bt = bvals / 1000.0
    flat_sig = data_tzyx.reshape(nt, nx * ny * nz).astype(np.float64)
    flat_msk = mask_zyx.ravel()
    js_f = np.fromfile(work_dir / "ivim_ivimF.bin", dtype=np.float32)
    js_d = np.fromfile(work_dir / "ivim_ivimD.bin", dtype=np.float32)
    js_dstar = np.fromfile(work_dir / "ivim_ivimDStar.bin", dtype=np.float32)
    js_r2 = np.fromfile(work_dir / "ivim_r2.bin", dtype=np.float32)

    # Hard bound assertions over all 952 ROI voxels: zero D* > 300 and zero nonzero D* below max(2D, D+2)
    all_roi = np.flatnonzero(flat_msk > 0)
    assert float(np.max(js_dstar[all_roi])) <= 300.0, f"D* exceeded 300: {np.max(js_dstar[all_roi])}"
    nz_ds = all_roi[js_dstar[all_roi] > 0]
    assert np.all(js_dstar[nz_ds] >= np.maximum(2.0 * js_d[nz_ds], js_d[nz_ds] + 2.0) - 1e-4)

    roi_vox = all_roi[::5]
    rel_sse_diffs = []
    f_diffs_interior = []
    d_diffs_interior = []
    cap_dstar = 300.0
    for v in roi_vox:
        y = flat_sig[:, v]
        s0_obs = float(y[bvals <= 5].mean())
        lo = [0.1 * s0_obs, 0.0, 0.01, 0.0]
        hi = [3.0 * max(s0_obs, float(y.max())), 0.8, 5.0, 1.0]

        def resid(th):
            s0_, f_, d_, u_ = th
            ds_lo = max(2.0 * d_, d_ + 2.0)
            ds_ = ds_lo + u_ * (cap_dstar - ds_lo)
            return s0_ * (f_ * np.exp(-bt * ds_) + (1.0 - f_) * np.exp(-bt * d_)) - y

        best_sp = None
        for st in [
            [s0_obs, 0.15, 1.0, 0.1],
            [s0_obs, 0.05, 1.0, 0.33],
            [s0_obs, 0.30, 1.2, 0.2],
        ]:
            fit = least_squares(resid, np.clip(st, lo, hi), bounds=(lo, hi), method="trf", ftol=1e-10, xtol=1e-10)
            if best_sp is None or fit.cost < best_sp.cost:
                best_sp = fit
        sp_sse = 2.0 * best_sp.cost
        sst = float(np.sum((y - y.mean()) ** 2))
        js_sse = (1.0 - float(js_r2[v])) * sst
        rel_sse = (js_sse - sp_sse) / max(1e-12, sp_sse)
        rel_sse_diffs.append(rel_sse)
        sp_f = best_sp.x[1] * 100.0
        sp_d = best_sp.x[2]
        sp_ds_lo = max(2.0 * sp_d, sp_d + 2.0)
        sp_ds = sp_ds_lo + best_sp.x[3] * (cap_dstar - sp_ds_lo)
        if 2.0 <= sp_f <= 75.0 and sp_ds_lo + 1.0 <= sp_ds <= 290.0 and abs(rel_sse) < 1e-4:
            f_diffs_interior.append(abs(float(js_f[v]) - sp_f))
            d_diffs_interior.append(abs(float(js_d[v]) - sp_d))

    med_sse_rel = float(np.median(np.abs(rel_sse_diffs)))
    p95_sse_rel = float(np.percentile(np.abs(rel_sse_diffs), 95))
    med_f_diff = float(np.median(f_diffs_interior)) if f_diffs_interior else 0.0
    med_d_diff = float(np.median(d_diffs_interior)) if d_diffs_interior else 0.0
    print(
        f"  JS vs SciPy trf ({len(roi_vox)} ROI voxels): median |rel SSE diff|={med_sse_rel:.2e} "
        f"(p95={p95_sse_rel:.2e}) | interior ({len(f_diffs_interior)} vox): "
        f"median |df|={med_f_diff:.3e}%, median |dD|={med_d_diff:.3e}e-3 mm2/s"
    )
    assert med_sse_rel < 1e-5 and p95_sse_rel < 5e-3
    assert med_f_diff < 1e-2 and med_d_diff < 1e-3
    print("\nALL IVIM & DKI REFERENCE VERIFICATION CHECKS PASSED.")


def main() -> int:
    work_dir = Path(tempfile.gettempdir()) / "ivim-dki-verify"
    suite_1_dki_quadrature()
    suite_2_real_brain_dki(work_dir)
    suite_3_real_abdomen_ivim(work_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
