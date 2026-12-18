#!/usr/bin/env python3
"""Prepare and verify both CC BY 4.0 real human brain examples for mt-mri:

1. qmrlab-ds-mtsat (OSF k4bs5 / ds-mtsat, DOI 10.17605/OSF.IO/TMDFU, CC BY 4.0):
   - Unmodified whole-brain 3T FLASH MTw (6 deg, 28 ms), PDw (6 deg, 28 ms), T1w (20 deg, 18 ms).
   - Note: The raw BIDS sidecar carries a known typo (RepetitionTimeExcitation: 28 ms for T1w,
     matching the OSF ref_T1map/ref_MTsat derivatives); these exact NIfTI bytes are byte-identical
     to qMRLab's mt_sat demo (osf.io/c5wdb v4), whose FitResults.mat confirms T1w TR = 18 ms
     (yielding physiological 3T WM T1 ≈ 0.99 s, GM T1 ≈ 1.67 s; auto-foreground median T1 = 1.082 s, MTsat = 2.60 p.u.).

2. qmri-bids-ds-mpm-b1 (Callaghan et al. 2019 doi:10.1016/j.dib.2019.104132 via OSF k4bs5 / ds-mpm, CC BY 4.0):
   - Echo-1 (TE = 2.3 ms, TR = 25 ms) MTw (6 deg), PDw (6 deg), T1w (21 deg) + hMRI processed
     transmit B1+ map (sub-01_TB1map.nii, percent units).
   - Rigidly coregisters MTw and T1w to PDw (using normalized cross-correlation on downsampled
     3D brain volumes) so inter-scan motion is removed before slab extraction.
   - Resamples TB1map onto the PDw grid using zero-aware normalized trilinear interpolation
     so outside-mask zeros never blend into brain tissue.
   - Extracts a 24-slice axial slab (updating sform/qform origin accurately) for compact browser loading.
"""

from __future__ import annotations

import hashlib
import json
import math
import pathlib
import tempfile
import urllib.request

import nibabel as nib
import numpy as np
from scipy.ndimage import affine_transform, map_coordinates
from scipy.optimize import minimize

OSF_SOURCES = {
    "ds-mtsat": {
        "mtw": ("sub-01_acq-MTon_MTS.nii.gz", "https://osf.io/download/42efn/"),
        "pdw": ("sub-01_acq-MToff_MTS.nii.gz", "https://osf.io/download/9f6zd/"),
        "t1w": ("sub-01_acq-T1w_MTS.nii.gz", "https://osf.io/download/9ue8r/"),
    },
    "ds-mpm": {
        "mtw": ("sub-01_acq-MTw_echo-1_flip-1_mt-on_MPM.nii", "https://osf.io/download/q5zet/"),
        "pdw": ("sub-01_acq-PDw_echo-1_flip-1_mt-off_MPM.nii", "https://osf.io/download/gphjc/"),
        "t1w": ("sub-01_acq-T1w_echo-1_flip-2_mt-off_MPM.nii", "https://osf.io/download/607574cff6585f0569615ef3/"),
        "b1map": ("sub-01_TB1map.nii", "https://osf.io/download/qcg6e/"),
    },
}


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(cache_dir: pathlib.Path, name: str, url: str) -> pathlib.Path:
    p = cache_dir / name
    if not p.exists():
        print(f"Downloading {name}...")
        req = urllib.request.Request(url, headers={"User-Agent": "neurodesk-webapps"})
        p.write_bytes(urllib.request.urlopen(req, timeout=180).read())
    return p


def rigid_matrix_from_params(params: np.ndarray, center: np.ndarray) -> np.ndarray:
    """6-DOF rigid transform in voxel index coordinates (tx, ty, tz, rx_deg, ry_deg, rz_deg) about center."""
    tx, ty, tz, rx_deg, ry_deg, rz_deg = params
    rx, ry, rz = math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], dtype=np.float64)
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], dtype=np.float64)
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], dtype=np.float64)
    R = Rz @ Ry @ Rx
    t = center - R @ center + np.array([tx, ty, tz], dtype=np.float64)
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R
    M[:3, 3] = t
    return M


def nmi_vectors(x: np.ndarray, y: np.ndarray, bins: int = 48) -> float:
    valid = y > 0
    if np.count_nonzero(valid) < 200:
        return 0.0
    h, _, _ = np.histogram2d(x[valid], y[valid], bins=bins)
    p = h / np.sum(h)
    px = np.sum(p, axis=1)
    py = np.sum(p, axis=0)
    nz = p > 0
    hx = -np.sum(px[px > 0] * np.log(px[px > 0]))
    hy = -np.sum(py[py > 0] * np.log(py[py > 0]))
    hxy = -np.sum(p[nz] * np.log(p[nz]))
    return -float((hx + hy) / hxy) if hxy > 0 else 0.0


def rigid_coregister_to_ref(moving_vol: np.ndarray, ref_vol: np.ndarray) -> tuple[np.ndarray, np.ndarray, dict]:
    """Bounded 6-DOF rigid coregistration via stratified foreground point sampling + Powell NMI."""
    sub = ref_vol[::3, ::3, ::3]
    thr = np.percentile(sub[sub > 0], 15)
    ix, iy, iz = np.nonzero(sub > thr)
    step = max(1, ix.size // 40000)
    pts = np.vstack([ix[::step] * 3.0, iy[::step] * 3.0, iz[::step] * 3.0]).astype(np.float64)
    ref_vals = ref_vol[pts[0].astype(int), pts[1].astype(int), pts[2].astype(int)].astype(np.float64)
    center = np.array(ref_vol.shape, dtype=np.float64) / 2.0
    mov_f32 = moving_vol.astype(np.float32)

    init_vals = map_coordinates(mov_f32, pts, order=1, mode="constant", cval=0.0)
    init_nmi = -nmi_vectors(ref_vals, init_vals)

    def obj(p):
        M = rigid_matrix_from_params(p, center)
        q = M[:3, :3] @ pts + M[:3, 3:4]
        vals = map_coordinates(mov_f32, q, order=1, mode="constant", cval=0.0)
        return nmi_vectors(ref_vals, vals)

    bounds = [(-6.0, 6.0), (-6.0, 6.0), (-6.0, 6.0), (-6.0, 6.0), (-6.0, 6.0), (-6.0, 6.0)]
    res = minimize(
        obj,
        np.zeros(6, dtype=np.float64),
        method="Powell",
        bounds=bounds,
        options={"xtol": 5e-3, "ftol": 1e-4, "maxiter": 25},
    )
    p1 = res.x
    opt_nmi = -float(res.fun)
    if opt_nmi <= init_nmi + 1e-4:
        p1 = np.zeros(6, dtype=np.float64)
    M1 = rigid_matrix_from_params(p1, center)

    if np.allclose(p1, 0.0):
        warped_full = mov_f32.copy()
    else:
        warped_full = affine_transform(mov_f32, M1[:3, :3], offset=M1[:3, 3], order=3, mode="constant", cval=0.0)
        warped_full = np.maximum(0.0, warped_full).astype(np.float32)

    final_vals = map_coordinates(warped_full, pts, order=1, mode="constant", cval=0.0)
    final_nmi = -nmi_vectors(ref_vals, final_vals)
    info = {
        "translation_vox": [round(float(v), 4) for v in p1[:3]],
        "rotation_deg": [round(float(v), 4) for v in p1[3:]],
        "nmi_before": round(init_nmi, 5),
        "nmi_after": round(final_nmi, 5),
        "matrix_vox": [[round(float(x), 6) for x in row] for row in M1],
    }
    return warped_full, M1, info


def zero_aware_resample_b1(b1_img: nib.Nifti1Image, target_shape: tuple[int, int, int], target_affine: np.ndarray) -> np.ndarray:
    """Resample B1+ map onto target grid using zero-aware normalized trilinear interpolation
    so masked background zeros (b1 == 0) never bleed into valid brain voxels."""
    b1_data = np.asarray(b1_img.get_fdata(dtype=np.float64))
    valid = (np.isfinite(b1_data) & (b1_data > 0)).astype(np.float64)
    b1_clean = np.where(valid > 0, b1_data, 0.0)

    # Map target voxel indices -> world RAS -> source B1+ voxel indices
    M = np.linalg.inv(b1_img.affine) @ target_affine
    nx, ny, nz = target_shape
    gx, gy, gz = np.meshgrid(np.arange(nx), np.arange(ny), np.arange(nz), indexing="ij")
    sx = M[0, 0] * gx + M[0, 1] * gy + M[0, 2] * gz + M[0, 3]
    sy = M[1, 0] * gx + M[1, 1] * gy + M[1, 2] * gz + M[1, 3]
    sz = M[2, 0] * gx + M[2, 1] * gy + M[2, 2] * gz + M[2, 3]
    coords = np.array([sx, sy, sz])

    num = map_coordinates(b1_clean, coords, order=1, mode="constant", cval=0.0)
    den = map_coordinates(valid, coords, order=1, mode="constant", cval=0.0)
    out = np.where(den >= 0.5, num / np.maximum(den, 1e-12), 0.0)
    return out.astype(np.float32)


def save_nifti(data: np.ndarray, affine: np.ndarray, out_path: pathlib.Path) -> dict:
    img = nib.Nifti1Image(data, affine)
    img.set_sform(affine, code=1)
    img.set_qform(affine, code=1)
    img.header.set_xyzt_units(xyz="mm", t="sec")
    nib.save(img, out_path)
    return {
        "name": out_path.name,
        "bytes": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
        "shape": list(data.shape),
    }


def main() -> None:
    work = pathlib.Path(tempfile.gettempdir()) / "mt-mri-prep"
    cache = work / "raw"
    out_dir = work / "upload"
    cache.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    # --- Example 1: qmrlab-ds-mtsat (unmodified whole-brain 128x128x96, 1.5 mm iso) ---
    mtsat_meta = {}
    for role, (fname, url) in OSF_SOURCES["ds-mtsat"].items():
        src = fetch(cache, fname, url)
        dst = out_dir / f"mtsat_{role}.nii.gz"
        dst.write_bytes(src.read_bytes())
        img = nib.load(dst)
        mtsat_meta[role] = {
            "source_name": fname,
            "source_url": url,
            "name": dst.name,
            "bytes": dst.stat().st_size,
            "sha256": sha256_file(dst),
            "shape": list(img.shape),
        }
    print("Prepared Example 1 (qmrlab-ds-mtsat):", json.dumps(mtsat_meta, indent=2))

    # --- Example 2: qmri-bids-ds-mpm-b1 (rigidly coregistered + zero-aware B1+ resampled slab) ---
    mpm_paths = {role: fetch(cache, fname, url) for role, (fname, url) in OSF_SOURCES["ds-mpm"].items()}
    mpm_src_hashes = {role: sha256_file(p) for role, p in mpm_paths.items()}

    pd_img = nib.load(mpm_paths["pdw"])
    mt_img = nib.load(mpm_paths["mtw"])
    t1_img = nib.load(mpm_paths["t1w"])
    b1_img = nib.load(mpm_paths["b1map"])

    pd_full = np.asarray(pd_img.get_fdata(dtype=np.float32))
    mt_full = np.asarray(mt_img.get_fdata(dtype=np.float32))
    t1_full = np.asarray(t1_img.get_fdata(dtype=np.float32))

    print("Coregistering ds-mpm MTw -> PDw...")
    mt_reg, _, mt_reg_info = rigid_coregister_to_ref(mt_full, pd_full)
    print("  MTw->PDw:", mt_reg_info)

    print("Coregistering ds-mpm T1w -> PDw...")
    t1_reg, _, t1_reg_info = rigid_coregister_to_ref(t1_full, pd_full)
    print("  T1w->PDw:", t1_reg_info)

    # Reorient PDw to closest canonical RAS so slices along axis 2 are clean axial brain slices,
    # then take a central 24-slice axial slab (2x in-plane downsample -> 1.6 mm in-plane, 0.8 mm through-plane, ~0.8 MB/vol)
    ornt = nib.io_orientation(pd_img.affine)
    pd_ras = nib.as_closest_canonical(nib.Nifti1Image(pd_full, pd_img.affine))
    mt_ras = nib.as_closest_canonical(nib.Nifti1Image(mt_reg, pd_img.affine))
    t1_ras = nib.as_closest_canonical(nib.Nifti1Image(t1_reg, pd_img.affine))

    ras_aff = pd_ras.affine.copy()
    pd_arr = np.asarray(pd_ras.dataobj, dtype=np.float32)
    mt_arr = np.asarray(mt_ras.dataobj, dtype=np.float32)
    t1_arr = np.asarray(t1_ras.dataobj, dtype=np.float32)

    # Crop central 24 axial slices (z = mid-12 .. mid+12) and downsample x,y by 2x for fast compact browser slab
    nx, ny, nz = pd_arr.shape
    z0 = nz // 2 - 12
    z1 = z0 + 24
    pd_slab = pd_arr[::2, ::2, z0:z1].astype(np.float32)
    mt_slab = mt_arr[::2, ::2, z0:z1].astype(np.float32)
    t1_slab = t1_arr[::2, ::2, z0:z1].astype(np.float32)

    # Exact updated slab affine: scale x,y columns by 2 and shift origin by z0 along column 2
    slab_aff = ras_aff.copy()
    slab_aff[:3, 0] *= 2.0
    slab_aff[:3, 1] *= 2.0
    slab_aff[:3, 3] = ras_aff[:3, 3] + z0 * ras_aff[:3, 2]

    b1_slab = zero_aware_resample_b1(b1_img, pd_slab.shape, slab_aff)
    pos_b1 = b1_slab[b1_slab > 0]
    print(f"Resampled B1+ slab shape={b1_slab.shape}, nonzero={pos_b1.size}/{b1_slab.size}, median={np.median(pos_b1):.2f}%, p05={np.percentile(pos_b1,5):.2f}%, p95={np.percentile(pos_b1,95):.2f}%")

    mpm_meta = {
        "source_hashes": mpm_src_hashes,
        "coregistration": {"mtw_to_pdw": mt_reg_info, "t1w_to_pdw": t1_reg_info},
        "slab_z_range_ras": [z0, z1],
        "files": {
            "mtw": save_nifti(mt_slab, slab_aff, out_dir / "mpm_b1_mtw.nii.gz"),
            "pdw": save_nifti(pd_slab, slab_aff, out_dir / "mpm_b1_pdw.nii.gz"),
            "t1w": save_nifti(t1_slab, slab_aff, out_dir / "mpm_b1_t1w.nii.gz"),
            "b1map": save_nifti(b1_slab, slab_aff, out_dir / "mpm_b1_map_pct.nii.gz"),
        },
    }
    print("Prepared Example 2 (qmri-bids-ds-mpm-b1):", json.dumps(mpm_meta["files"], indent=2))

    # Write provenance README.md
    readme = f"""# MT MRI (`mt-mri`) Example Datasets

Both example datasets are derived from **qMRI-BIDS** (`OSF k4bs5`, **CC BY 4.0**).

## 1. `qmrlab-ds-mtsat` — Whole-Brain 3T Human MTsat (No B1+)
- **Source:** qMRI-BIDS `ds-mtsat` (Agah Karakuzu / qMRLab, DOI: `10.17605/OSF.IO/TMDFU`, CC BY 4.0).
- **Files (unmodified source bytes, 128 × 128 × 96, 1.5 mm isotropic):**
  - `mtsat_mtw.nii.gz` (`sub-01_acq-MTon_MTS.nii.gz`, SHA-256 `{mtsat_meta['mtw']['sha256']}`)
  - `mtsat_pdw.nii.gz` (`sub-01_acq-MToff_MTS.nii.gz`, SHA-256 `{mtsat_meta['pdw']['sha256']}`)
  - `mtsat_t1w.nii.gz` (`sub-01_acq-T1w_MTS.nii.gz`, SHA-256 `{mtsat_meta['t1w']['sha256']}`)
- **Protocol:** `MTw` 6° / 28 ms, `PDw` 6° / 28 ms, `T1w` 20° / **18 ms**.
- **Important Sidecar Note:** The raw BIDS sidecar `sub-01_acq-T1w_MTS.json` on OSF lists `RepetitionTimeExcitation: 28` (a known typo in ms, matching the OSF `ref_T1map`/`ref_MTsat` derivatives); these exact NIfTI bytes are SHA-256-identical to qMRLab's official `mt_sat` demo (`osf.io/c5wdb` v4), whose `FitResults.mat` confirms the true `T1w TR = 18 ms` (yielding physiological 3T WM `T1 ≈ 0.99 s`, GM `T1 ≈ 1.67 s`; auto-foreground median `T1 = 1.082 s`, `MTsat = 2.60 p.u.`).

## 2. `qmri-bids-ds-mpm-b1` — 3T Human Brain MPM Slab with Measured B1+ Map
- **Source:** Callaghan MF, Lutti A, Ashburner J, et al. *Example dataset for the hMRI toolbox*, Data in Brief (2019) 25:104132 (`doi:10.1016/j.dib.2019.104132`), distributed via qMRI-BIDS `ds-mpm` (`OSF k4bs5`, `doi:10.1038/s41597-022-01571-4`, Siemens Prisma 3T, CC BY 4.0), echo-1 (`TE = 2.3 ms`, `TR = 25 ms`, `MTw 6°`, `PDw 6°`, `T1w 21°`) + hMRI processed transmit B1+ map (`derivatives/hmri/sub-01/fmap/sub-01_TB1map.nii`, percent units, 100 = nominal).
- **Source SHA-256s:**
  - `MTw`: `{mpm_src_hashes['mtw']}`
  - `PDw`: `{mpm_src_hashes['pdw']}`
  - `T1w`: `{mpm_src_hashes['t1w']}`
  - `TB1map`: `{mpm_src_hashes['b1map']}`
- **Preprocessing (`apps/mt-mri/scripts/prepare_example.py`):**
  1. Rigidly coregistered `MTw` and `T1w` to `PDw` (6-DOF Powell NMI optimization):
     - `MTw -> PDw`: translation `{mt_reg_info['translation_vox']}` vox, rotation `{mt_reg_info['rotation_deg']}` deg (NMI `{mt_reg_info['nmi_before']}` → `{mt_reg_info['nmi_after']}`).
     - `T1w -> PDw`: translation `{t1_reg_info['translation_vox']}` vox, rotation `{t1_reg_info['rotation_deg']}` deg (NMI `{t1_reg_info['nmi_before']}` → `{t1_reg_info['nmi_after']}`).
  2. Reoriented to canonical RAS, extracted 24 central axial slices (`z = {z0}..{z1-1}`), downsampled in-plane 2× (`1.6 × 1.6 × 0.8 mm`) with exact updated `sform`/`qform` affine.
  3. Resampled `sub-01_TB1map.nii` onto the exact slab grid using zero-aware normalized trilinear interpolation (`den >= 0.5`) so masked background zeros never blend into brain tissue.
"""
    (out_dir / "README.md").write_text(readme)
    (work / "manifest.json").write_text(json.dumps({"mtsat": mtsat_meta, "mpm": mpm_meta}, indent=2))
    print(f"All outputs written to {out_dir}")


if __name__ == "__main__":
    main()
