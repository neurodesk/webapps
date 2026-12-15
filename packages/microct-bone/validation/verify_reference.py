#!/usr/bin/env python3
"""Independent Python/SciPy reference verification for @neurodesk/microct-bone.

Suite 1: Synthetic analytical, unpruned brute-force anisotropic local thickness,
         and rectangular-pixel cortical parity against SciPy/NumPy (asserting
         Ct.Ar, Tt.Ar, Ma.Ar, closed Ct.Po, Imax, Imin, J, and Ct.Th separately).
Suite 2: Real Xradia micro-CT human trabecular bone (BMLPL_001_REF_17_SEG_SUB,
         Zenodo 10.5281/zenodo.11061947, CC BY 4.0) pinned at Hugging Face
         neurodeskorg/webapps@a56002f3f742c1fbd2ab3de912b6b68c6fd495e1,
         verified against SciPy EDT local thickness and compared transparently
         against published ORMIR_XCT Python and phase-masked Scanco IPL maps.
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
from scipy.ndimage import distance_transform_edt, label

REPO_ROOT = Path(__file__).resolve().parents[3]
PKG_ROOT = Path(__file__).resolve().parents[1]

HF_COMMIT = "a56002f3f742c1fbd2ab3de912b6b68c6fd495e1"
HF_URL = (
    f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{HF_COMMIT}/"
    "microct-bone/examples/bmlpl_001_trabecular_17um.nii.gz"
)
HF_SHA256 = "95802d5363d083306b0101cc5bb27146c6c0498d58c56e496ad48734f90a8f61"

ZENODO_BASE = "https://zenodo.org/api/records/11061947/files"
ZENODO_REFS = {
    "BMLPL_001_REF_17_SEG_SUB_dt_py.nii": "0ba7eaf7a70a90e7cb2ba319439882556e4ab42ad13d4eb9272c53e85d57a652",
    "BMLPL_001_REF_17_SEG_SUB_inv_dt_py.nii": "ecf82de8cf24be004ad52ac0a39f39d2c591beea3348e60b8071bd681d20cbd7",
    "BMLPL_001_REF_17_SEG_SUB_DT_THICK_CONVERT.nii": "b5fead5b351f3baf5c9f06c4eff24013ac5c373bf111450715d0e013b5e48e2f",
    "BMLPL_001_REF_17_SEG_SUB_DT_SP_CONVERT.nii": "7c68880e26cfad2f8e489202d583713ec9f971bcea81306bba7b360c74fc7d6c",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_file(path: Path, url: str, expected_sha: str, retries: int = 3) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and sha256_file(path) == expected_sha:
        return path
    last_err = None
    for attempt in range(retries):
        try:
            urllib.request.urlretrieve(url, path)
            got = sha256_file(path)
            if got != expected_sha:
                raise RuntimeError(f"SHA-256 mismatch for {path.name}: got {got}, expected {expected_sha}")
            return path
        except Exception as err:
            last_err = err
            if attempt + 1 < retries:
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"Failed to download {url}: {last_err}")


def py_unpruned_local_thickness_mm(fg_zyx: np.ndarray, spacing_xyz: tuple[float, float, float]) -> np.ndarray:
    """Completely independent unpruned brute-force open-ball local thickness oracle (small grids)."""
    dx, dy, dz = spacing_xyz
    r_mm = distance_transform_edt(fg_zyx, sampling=(dz, dy, dx))
    nz, ny, nx = fg_zyx.shape
    zz, yy, xx = np.meshgrid(np.arange(nz) * dz, np.arange(ny) * dy, np.arange(nx) * dx, indexing="ij")
    out_r = np.zeros_like(r_mm, dtype=np.float64)
    for cz, cy, cx in np.argwhere(fg_zyx):
        r = r_mm[cz, cy, cx]
        if r <= 0:
            continue
        d2 = (xx - cx * dx) ** 2 + (yy - cy * dy) ** 2 + (zz - cz * dz) ** 2
        np.maximum(out_r, r, out=out_r, where=d2 < (r * r) * (1.0 - 16.0 * np.finfo(np.float64).eps))
    return np.where(fg_zyx, 2.0 * out_r, 0.0).astype(np.float32)


def py_local_thickness_mm(fg_zyx: np.ndarray, spacing_xyz: tuple[float, float, float]) -> np.ndarray:
    """SciPy-EDT open-ball Hildebrand-Rüegsegger 3D local thickness (diameter in mm) for large grids."""
    dx, dy, dz = spacing_xyz
    r_mm = distance_transform_edt(fg_zyx, sampling=(dz, dy, dx))
    nz, ny, nx = fg_zyx.shape

    redundant = np.zeros_like(fg_zyx, dtype=bool)
    for oz in (-1, 0, 1):
        for oy in (-1, 0, 1):
            for ox in (-1, 0, 1):
                if ox == 0 and oy == 0 and oz == 0:
                    continue
                step = math.sqrt((ox * dx) ** 2 + (oy * dy) ** 2 + (oz * dz) ** 2)
                zs = slice(max(0, -oz), min(nz, nz - oz))
                ys = slice(max(0, -oy), min(ny, ny - oy))
                xs = slice(max(0, -ox), min(nx, nx - ox))
                zd = slice(max(0, oz), min(nz, nz + oz))
                yd = slice(max(0, oy), min(ny, ny + oy))
                xd = slice(max(0, ox), min(nx, nx + ox))
                redundant[zs, ys, xs] |= fg_zyx[zd, yd, xd] & (r_mm[zd, yd, xd] >= r_mm[zs, ys, xs] + step)

    coords = np.argwhere(fg_zyx & (~redundant) & (r_mm > 0))
    radii = r_mm[coords[:, 0], coords[:, 1], coords[:, 2]]
    order = np.argsort(-radii, kind="mergesort")
    coords = coords[order]
    radii = radii[order]

    out_r = np.zeros_like(r_mm, dtype=np.float64)
    zz_grid = np.arange(nz)
    yy_grid = np.arange(ny)
    xx_grid = np.arange(nx)
    for (cz, cy, cx), r in zip(coords, radii):
        r_sq = (r * r) * (1.0 - 16.0 * np.finfo(np.float64).eps)
        rz = int(math.ceil(r / dz))
        ry = int(math.ceil(r / dy))
        rx = int(math.ceil(r / dx))
        z0, z1 = max(0, cz - rz), min(nz, cz + rz + 1)
        y0, y1 = max(0, cy - ry), min(ny, cy + ry + 1)
        x0, x1 = max(0, cx - rx), min(nx, cx + rx + 1)
        dz2 = ((zz_grid[z0:z1] - cz) * dz) ** 2
        dy2 = ((yy_grid[y0:y1] - cy) * dy) ** 2
        dx2 = ((xx_grid[x0:x1] - cx) * dx) ** 2
        mask = (dx2[None, None, :] + dy2[None, :, None] + dz2[:, None, None]) < r_sq
        sub = out_r[z0:z1, y0:y1, x0:x1]
        np.maximum(sub, r, out=sub, where=mask)

    return np.where(fg_zyx, 2.0 * out_r, 0.0).astype(np.float32)


def run_node_analysis(
    vol_zyx: np.ndarray,
    affine_4x4: np.ndarray,
    analysis_mode: str = "trabecular",
    threshold_mode: str = "auto",
    slice_axis: str = "z",
    out_dir: Path | None = None,
) -> dict:
    assert out_dir is not None
    out_dir.mkdir(parents=True, exist_ok=True)
    nz, ny, nx = vol_zyx.shape
    raw_path = out_dir / "input.f32"
    np.ascontiguousarray(vol_zyx, dtype=np.float32).tofile(raw_path)

    script = f"""
import fs from 'node:fs';
import {{ analyzeMicroCtBone }} from '{(PKG_ROOT / "src/index.js").as_posix()}';

const buf = fs.readFileSync({json.dumps(str(raw_path))});
const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const dims = [{nx}, {ny}, {nz}];
const affine = {json.dumps(affine_4x4.tolist())};
const res = analyzeMicroCtBone({{
  data,
  dims,
  affine,
  analysisMode: {json.dumps(analysis_mode)},
  thresholdMode: {json.dumps(threshold_mode)},
  sliceAxis: {json.dumps(slice_axis)},
}});
if (res.maps.tbThMm) {{
  fs.writeFileSync({json.dumps(str(out_dir / "tb_th.f32"))}, Buffer.from(res.maps.tbThMm.buffer));
}}
if (res.maps.tbSpMm) {{
  fs.writeFileSync({json.dumps(str(out_dir / "tb_sp.f32"))}, Buffer.from(res.maps.tbSpMm.buffer));
}}
if (res.maps.ctThMm) {{
  fs.writeFileSync({json.dumps(str(out_dir / "ct_th.f32"))}, Buffer.from(res.maps.ctThMm.buffer));
}}
console.log(JSON.stringify({{
  summary: res.summary,
  segmentation: res.segmentation,
  diagnostics: res.diagnostics,
}}));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout.strip())


def suite_1_synthetic(work_dir: Path) -> None:
    print("=== Suite 1: Synthetic Analytical, Unpruned Anisotropic Oracle & Cortical Parity ===")

    # 1A. Completely independent unpruned brute-force oracle on a random anisotropic 12x11x10 grid
    rng = np.random.default_rng(2026)
    rand_vol = (rng.random((10, 11, 12)) > 0.35).astype(np.uint8)
    dx, dy, dz = 0.013, 0.019, 0.027
    js_rand = run_node_analysis(rand_vol, np.diag([dx, dy, dz, 1.0]), out_dir=work_dir / "unpruned_rand")
    py_rand_th = py_unpruned_local_thickness_mm(rand_vol.astype(bool), (dx, dy, dz))
    py_rand_sp = py_unpruned_local_thickness_mm(~rand_vol.astype(bool), (dx, dy, dz))
    js_rand_th = np.fromfile(work_dir / "unpruned_rand/tb_th.f32", dtype=np.float32).reshape(rand_vol.shape)
    js_rand_sp = np.fromfile(work_dir / "unpruned_rand/tb_sp.f32", dtype=np.float32).reshape(rand_vol.shape)
    rand_th_diff = float(np.max(np.abs(js_rand_th - py_rand_th)))
    rand_sp_diff = float(np.max(np.abs(js_rand_sp - py_rand_sp)))
    print(
        f"Unpruned brute-force anisotropic oracle (12x11x10, 13x19x27 um): "
        f"Tb.Th max diff={rand_th_diff:.2e} mm, Tb.Sp max diff={rand_sp_diff:.2e} mm"
    )
    assert rand_th_diff < 1e-6 and rand_sp_diff < 1e-6

    # 1B. Anisotropic trabecular slab (dx=0.015, dy=0.020, dz=0.025 mm), thickness 8 voxels along Z
    dims_zyx = (24, 18, 16)
    sdx, sdy, sdz = 0.015, 0.020, 0.025
    slab = np.zeros(dims_zyx, dtype=np.uint8)
    slab[8:16, :, :] = 1
    js_slab = run_node_analysis(slab, np.diag([sdx, sdy, sdz, 1.0]), out_dir=work_dir / "slab")
    expected_bs = 2.0 * (16 * sdx) * (18 * sdy)
    bs_err = abs(js_slab["summary"]["bsMm2"] - expected_bs) / expected_bs
    print(
        f"Anisotropic slab (8 vox Z): Tb.Th={js_slab['summary']['tbThMm']['mean']:.6f} mm, "
        f"BS rel err={bs_err:.2e}"
    )
    assert abs(js_slab["summary"]["tbThMm"]["mean"] - 0.2) < 1e-6 and bs_err < 1e-12

    # 1C. Rectangular-pixel elliptical cortical ring with intracortical pore:
    #     independently assert Ct.Ar, Tt.Ar, Ma.Ar, closed Ct.Po, Imax, Imin, J, and Ct.Th
    nz, ny, nx = 8, 61, 61
    du, dv, dw = 0.015, 0.025, 0.020  # rectangular in-plane pixels -> distinct Imax != Imin & distinct self-inertia
    yy2, xx2 = np.ogrid[:ny, :nx]
    x_mm = (xx2 - 30) * du
    y_mm = (yy2 - 30) * dv
    # Elliptical outer & inner walls rotated 25 degrees so Iuv != 0
    ang = math.radians(25.0)
    xr = x_mm * math.cos(ang) + y_mm * math.sin(ang)
    yr = -x_mm * math.sin(ang) + y_mm * math.cos(ang)
    outer = (xr / 0.36) ** 2 + (yr / 0.28) ** 2 <= 1.0
    inner = (xr / 0.22) ** 2 + (yr / 0.16) ** 2 < 1.0
    ring2d = outer & (~inner)
    pore2d = ((xr - 0.29) ** 2 + yr ** 2) <= 0.035 ** 2
    cort = np.repeat((ring2d & (~pore2d))[None, :, :].astype(np.uint8), nz, axis=0)

    js_cort = run_node_analysis(
        cort, np.diag([du, dv, dw, 1.0]), analysis_mode="cortical", slice_axis="z", out_dir=work_dir / "cortical"
    )
    bone_2d = cort[0].astype(bool)
    area_px = du * dv
    # Independent hole labeling (4-connected)
    holes, n_h = label(~bone_2d)
    border_ids = set(np.unique(holes[0, :])) | set(np.unique(holes[-1, :])) | set(np.unique(holes[:, 0])) | set(np.unique(holes[:, -1]))
    enclosed_sizes = sorted(
        [(int((holes == h).sum()), h) for h in range(1, n_h + 1) if h not in border_ids],
        reverse=True,
    )
    marrow_px, marrow_id = enclosed_sizes[0]
    pore_px = sum(sz for sz, _ in enclosed_sizes[1:])
    bone_px = int(bone_2d.sum())
    py_ct_ar = bone_px * area_px
    py_ma_ar = marrow_px * area_px
    py_tt_ar = (bone_px + marrow_px + pore_px) * area_px
    py_ct_po = 100.0 * pore_px / (bone_px + pore_px)

    ys_idx, xs_idx = np.nonzero(bone_2d)
    ux = (xs_idx + 0.5) * du
    vy = (ys_idx + 0.5) * dv
    dux = ux - ux.mean()
    dvy = vy - vy.mean()
    iuu = np.sum(area_px * dvy ** 2 + area_px * (dv ** 2) / 12.0)
    ivv = np.sum(area_px * dux ** 2 + area_px * (du ** 2) / 12.0)
    iuv = np.sum(area_px * dux * dvy)
    disc = math.hypot(iuu - ivv, 2.0 * iuv)
    py_imax = 0.5 * (iuu + ivv + disc)
    py_imin = 0.5 * (iuu + ivv - disc)
    py_j = py_imax + py_imin

    pore_fill_2d = bone_2d.copy()
    for _, hid in enclosed_sizes[1:]:
        pore_fill_2d |= holes == hid
    py_ct_th = py_local_thickness_mm(np.repeat(pore_fill_2d[None, :, :], nz, axis=0), (du, dv, dw))
    js_ct_th = np.fromfile(work_dir / "cortical/ct_th.f32", dtype=np.float32).reshape((nz, ny, nx))
    ct_th_diff = float(np.max(np.abs(js_ct_th - py_ct_th)))

    cs = js_cort["summary"]
    ctar_rel = abs(cs["ctArMeanMm2"] - py_ct_ar) / py_ct_ar
    ttar_rel = abs(cs["ttArMeanMm2"] - py_tt_ar) / py_tt_ar
    maar_rel = abs(cs["maArMeanMm2"] - py_ma_ar) / py_ma_ar
    ctpo_rel = abs(cs["closedCtPoMeanPct"] - py_ct_po) / py_ct_po
    imax_rel = abs(cs["imaxMeanMm4"] - py_imax) / py_imax
    imin_rel = abs(cs["iminMeanMm4"] - py_imin) / py_imin
    j_rel = abs(cs["jMeanMm4"] - py_j) / py_j
    print(
        f"Anisotropic rotated cortical ring (15x25x20 um): "
        f"Ct.Ar={cs['ctArMeanMm2']:.6f} (rel={ctar_rel:.2e}), "
        f"Tt.Ar={cs['ttArMeanMm2']:.6f} (rel={ttar_rel:.2e}), "
        f"Ma.Ar={cs['maArMeanMm2']:.6f} (rel={maar_rel:.2e}), "
        f"Ct.Po={cs['closedCtPoMeanPct']:.3f}% (rel={ctpo_rel:.2e}), "
        f"Imax={cs['imaxMeanMm4']:.6f} (rel={imax_rel:.2e}), "
        f"Imin={cs['iminMeanMm4']:.6f} (rel={imin_rel:.2e}), "
        f"J={cs['jMeanMm4']:.6f} (rel={j_rel:.2e}), "
        f"Ct.Th max diff={ct_th_diff:.2e} mm"
    )
    assert max(ctar_rel, ttar_rel, maar_rel, ctpo_rel, imax_rel, imin_rel, j_rel) < 1e-12
    assert py_imax > 1.2 * py_imin  # genuinely distinct principal axes
    assert ct_th_diff < 1e-6


def suite_2_real_microct(work_dir: Path) -> None:
    print("\n=== Suite 2: Real Xradia Micro-CT Trabecular Bone (BMLPL_001_REF_17_SEG_SUB, Zenodo 11061947) ===")
    probe_dir = Path(tempfile.gettempdir()) / "microct-probe"
    hf_file = ensure_file(probe_dir / "bmlpl_001_trabecular_17um.nii.gz", HF_URL, HF_SHA256)
    img = nib.load(str(hf_file))
    data_xyz = np.asarray(img.dataobj)
    vol_zyx = np.ascontiguousarray(data_xyz.transpose(2, 1, 0))
    aff_hdr = img.affine.copy()
    hdr_zooms = tuple(float(np.linalg.norm(aff_hdr[:3, i])) for i in range(3))
    print(
        f"Dataset: {hf_file.name} (SHA-256 verified), shape={data_xyz.shape}, "
        f"header spacing={hdr_zooms[0]*1000:.3f} x {hdr_zooms[1]*1000:.3f} x {hdr_zooms[2]*1000:.3f} um"
    )

    js_hdr = run_node_analysis(vol_zyx, aff_hdr, out_dir=work_dir / "real_hdr")
    bone_zyx = vol_zyx > 0
    py_th_hdr = py_local_thickness_mm(bone_zyx, hdr_zooms)
    py_sp_hdr = py_local_thickness_mm(~bone_zyx, hdr_zooms)
    js_th_hdr = np.fromfile(work_dir / "real_hdr/tb_th.f32", dtype=np.float32).reshape(vol_zyx.shape)
    js_sp_hdr = np.fromfile(work_dir / "real_hdr/tb_sp.f32", dtype=np.float32).reshape(vol_zyx.shape)

    th_max_diff = float(np.max(np.abs(js_th_hdr - py_th_hdr)))
    sp_max_diff = float(np.max(np.abs(js_sp_hdr - py_sp_hdr)))
    s = js_hdr["summary"]
    c = s["connectivity"]
    print(
        f"Header spacing ({hdr_zooms[0]*1000:.3f} um): "
        f"BV/TV={s['bvTvPct']:.4f}%, TV={s['tvMm3']:.4f} mm3, BV={s['bvMm3']:.4f} mm3, "
        f"BS={s['bsMm2']:.4f} mm2, BS/BV={s['bsBvMmInv']:.4f} mm-1"
    )
    print(
        f"  Tb.Th = {s['tbThMm']['mean']:.6f} +/- {s['tbThMm']['sd']:.6f} mm "
        f"(JS vs SciPy EDT local-thickness max voxel diff = {th_max_diff:.2e} mm)"
    )
    print(
        f"  Tb.Sp = {s['tbSpMm']['mean']:.6f} +/- {s['tbSpMm']['sd']:.6f} mm "
        f"(JS vs SciPy EDT local-thickness max voxel diff = {sp_max_diff:.2e} mm)"
    )
    print(
        f"  Tb.N(spacing-derived)={s['tbNSpacingMmInv']:.4f} mm-1, Tb.N*(plate)={s['tbNPlateMmInv']:.4f} mm-1, "
        f"chi_raw={c['chiRaw']}, chi_edge={c['chiEdgeCorrected']:.3f}, "
        f"beta0={c['beta0']}, beta2={c['beta2']}, Conn.D(BoneJ)={c['connDBoneJ']:.4f} mm-3"
    )
    assert th_max_diff < 1e-6 and sp_max_diff < 1e-6

    aff_nom = np.diag([0.01759, 0.01759, 0.01759, 1.0])
    js_nom = run_node_analysis(vol_zyx, aff_nom, out_dir=work_dir / "real_nom")
    js_th_nom = js_nom["summary"]["tbThMm"]["mean"]
    js_sp_nom = js_nom["summary"]["tbSpMm"]["mean"]

    ref_paths = {}
    for fname, sha in ZENODO_REFS.items():
        ref_paths[fname] = ensure_file(probe_dir / fname, f"{ZENODO_BASE}/{fname}/content", sha)

    bone_xyz = data_xyz > 0
    ormir_th = np.asarray(nib.load(str(ref_paths["BMLPL_001_REF_17_SEG_SUB_dt_py.nii"])).dataobj)
    ormir_sp = np.asarray(nib.load(str(ref_paths["BMLPL_001_REF_17_SEG_SUB_inv_dt_py.nii"])).dataobj)
    ipl_th = np.asarray(nib.load(str(ref_paths["BMLPL_001_REF_17_SEG_SUB_DT_THICK_CONVERT.nii"])).dataobj)
    ipl_sp = np.asarray(nib.load(str(ref_paths["BMLPL_001_REF_17_SEG_SUB_DT_SP_CONVERT.nii"])).dataobj)

    ormir_th_mean = float(ormir_th[bone_xyz].mean())
    ormir_sp_mean = float(ormir_sp[~bone_xyz].mean())
    ipl_th_mean = float(ipl_th[bone_xyz].mean())
    ipl_sp_mean = float(ipl_sp[~bone_xyz].mean())

    th_ormir_rel = 100.0 * (js_th_nom - ormir_th_mean) / ormir_th_mean
    sp_ormir_rel = 100.0 * (js_sp_nom - ormir_sp_mean) / ormir_sp_mean
    th_ipl_rel = 100.0 * (js_th_nom - ipl_th_mean) / ipl_th_mean
    sp_ipl_rel = 100.0 * (js_sp_nom - ipl_sp_mean) / ipl_sp_mean

    print(f"\nNominal 17.59 um cross-implementation comparison (Zenodo 11061947):")
    print(
        f"  Tb.Th: JS={js_th_nom:.5f} mm | ORMIR_XCT={ormir_th_mean:.5f} mm ({th_ormir_rel:+.2f}%) | "
        f"Scanco IPL={ipl_th_mean:.5f} mm ({th_ipl_rel:+.2f}%)"
    )
    print(
        f"  Tb.Sp: JS={js_sp_nom:.5f} mm | ORMIR_XCT={ormir_sp_mean:.5f} mm ({sp_ormir_rel:+.2f}%) | "
        f"Scanco IPL={ipl_sp_mean:.5f} mm ({sp_ipl_rel:+.2f}%)"
    )
    assert abs(th_ormir_rel) < 0.5 and abs(sp_ormir_rel) < 0.5
    print("\nALL REFERENCE VERIFICATION CHECKS PASSED.")


def main() -> int:
    work_dir = Path(tempfile.gettempdir()) / "microct-bone-verify"
    suite_1_synthetic(work_dir)
    suite_2_real_microct(work_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
