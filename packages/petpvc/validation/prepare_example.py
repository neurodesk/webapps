#!/usr/bin/env python3
"""
Reproducible preparation script for the CC0 OpenNeuro ds001421 v1.4.1 ([11C]SB207145
Siemens HRRT brain PET + FreeSurfer parcellation) example dataset.

Steps:
1. Compute duration-weighted late mean activity (Bq/mL) across frames 32..37 (60-120 min).
2. Perform 2-stage coarse-to-fine 6-DOF rigid Normalized Mutual Information (NMI)
   registration aligning FreeSurfer T1.mgz to the late mean PET volume.
3. Resample late-mean PET (linear) and aparc+aseg.mgz (nearest-neighbor) onto a cropped
   2.0 mm isotropic brain bounding-box grid in registered PET space.
4. Group FreeSurfer labels into 8 canonical regions (0=Background, 1=Cerebral Cortex,
   2=White Matter, 3=Striatum, 4=Thalamus, 5=Hippocampus & Amygdala, 6=Cerebellum,
   7=Brainstem) and render a tri-planar QC overlay PNG to verify anatomical alignment.
"""
import argparse
import json
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image
from scipy.ndimage import affine_transform, binary_dilation
from scipy.optimize import minimize


# Canonical FreeSurfer aparc+aseg grouping (8 regions, 0..7)
def group_freesurfer_labels(raw: np.ndarray) -> np.ndarray:
    out = np.zeros(raw.shape, dtype=np.int16)
    # 1: Cerebral Cortex (lh/rh ribbon 3, 42 and all cortical aparc 1000..2999)
    out[(raw == 3) | (raw == 42) | ((raw >= 1000) & (raw <= 2999))] = 1
    # 2: White Matter (2, 41, 77, 251..255, 7, 46 cerebellar WM? keep cerebral WM + CC)
    out[(raw == 2) | (raw == 41) | (raw == 77) | ((raw >= 251) & (raw <= 255))] = 2
    # 3: Striatum (Caudate 11, 50; Putamen 12, 51; Pallidum 13, 52; Accumbens 26, 58)
    for lbl in (11, 12, 13, 26, 50, 51, 52, 58):
        out[raw == lbl] = 3
    # 4: Thalamus (9, 10, 48, 49)
    for lbl in (9, 10, 48, 49):
        out[raw == lbl] = 4
    # 5: Hippocampus & Amygdala (17, 18, 53, 54)
    for lbl in (17, 18, 53, 54):
        out[raw == lbl] = 5
    # 6: Cerebellum (7, 8, 46, 47)
    for lbl in (7, 8, 46, 47):
        out[raw == lbl] = 6
    # 7: Brainstem & Ventral DC (16, 28, 60)
    for lbl in (16, 28, 60):
        out[raw == lbl] = 7
    return out


def euler_rigid_matrix(params: np.ndarray, center: np.ndarray) -> np.ndarray:
    """Build 4x4 rigid transform rotating about `center` (mm) then translating (tx, ty, tz, rx, ry, rz)."""
    tx, ty, tz, rx, ry, rz = params
    cx, sx = np.cos(rx), np.sin(rx)
    cy, sy = np.cos(ry), np.sin(ry)
    cz, sz = np.cos(rz), np.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], dtype=np.float64)
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], dtype=np.float64)
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], dtype=np.float64)
    R = Rz @ Ry @ Rx
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R
    M[:3, 3] = center - R @ center + np.array([tx, ty, tz], dtype=np.float64)
    return M


def nmi_loss(fixed: np.ndarray, moving: np.ndarray, mask: np.ndarray, bins: int = 48) -> float:
    f = fixed[mask]
    m = moving[mask]
    if f.size < 500:
        return 0.0
    f_hi = np.percentile(f, 99.5)
    m_hi = np.percentile(m, 99.5)
    if f_hi <= 0 or m_hi <= 0:
        return 0.0
    f_idx = np.clip((f / f_hi * (bins - 1)).astype(np.int32), 0, bins - 1)
    m_idx = np.clip((m / m_hi * (bins - 1)).astype(np.int32), 0, bins - 1)
    joint = np.bincount(f_idx * bins + m_idx, minlength=bins * bins).reshape(bins, bins).astype(np.float64)
    total = joint.sum()
    if total <= 0:
        return 0.0
    p_xy = joint / total
    p_x = p_xy.sum(axis=1)
    p_y = p_xy.sum(axis=0)
    nz_xy = p_xy > 0
    nz_x = p_x > 0
    nz_y = p_y > 0
    h_xy = -np.sum(p_xy[nz_xy] * np.log(p_xy[nz_xy]))
    h_x = -np.sum(p_x[nz_x] * np.log(p_x[nz_x]))
    h_y = -np.sum(p_y[nz_y] * np.log(p_y[nz_y]))
    return -(h_x + h_y) / h_xy if h_xy > 0 else 0.0


def render_qc_png(pet: np.ndarray, parc: np.ndarray, out_path: Path) -> None:
    """Render side-by-side Axial, Coronal, Sagittal PET grayscale + colored parcellation contours."""
    # Pick slice passing through striatum (label 3) center of mass
    striatum_coords = np.argwhere(parc == 3)
    cx, cy, cz = np.round(striatum_coords.mean(axis=0)).astype(int)
    p99 = float(np.percentile(pet[parc > 0], 99.0)) if np.any(parc > 0) else float(pet.max())
    scale = 255.0 / max(p99, 1e-6)

    palette = {
        1: (0, 220, 255),   # Cortex: cyan
        2: (120, 180, 255), # WM: light blue
        3: (255, 70, 70),   # Striatum: red
        4: (255, 220, 40),  # Thalamus: yellow
        5: (255, 80, 255),  # Hipp/Amyg: magenta
        6: (80, 255, 110),  # Cerebellum: green
        7: (255, 150, 50),  # Brainstem: orange
    }

    def make_panel(pet2d: np.ndarray, parc2d: np.ndarray) -> np.ndarray:
        p = np.rot90(pet2d)
        m = np.rot90(parc2d)
        gray = np.clip(p * scale, 0, 255).astype(np.uint8)
        rgb = np.stack([gray, gray, gray], axis=-1)
        for lbl, color in palette.items():
            region = m == lbl
            if not np.any(region):
                continue
            # 1-pixel boundary outline
            edge = binary_dilation(region) & (~region)
            rgb[edge] = color
        return rgb

    panels = [
        make_panel(pet[:, :, cz], parc[:, :, cz]),
        make_panel(pet[:, cy, :], parc[:, cy, :]),
        make_panel(pet[cx, :, :], parc[cx, :, :]),
    ]
    h = max(p.shape[0] for p in panels)
    padded = []
    for p in panels:
        canvas = np.zeros((h, p.shape[1], 3), dtype=np.uint8)
        y0 = (h - p.shape[0]) // 2
        canvas[y0:y0 + p.shape[0], :, :] = p
        padded.append(canvas)
    mosaic = np.concatenate(padded, axis=1)
    # Upscale 3x with nearest neighbor for crisp inspection
    img = Image.fromarray(mosaic).resize((mosaic.shape[1] * 3, mosaic.shape[0] * 3), Image.NEAREST)
    img.save(out_path)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--in-dir", required=True)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    in_dir = Path(args.in_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    meta = json.loads((in_dir / "pet.json").read_text())
    assert meta.get("ImageDecayCorrected") is True
    assert meta.get("Units") == "Bq/mL"

    # 1. Duration-weighted late mean activity (frames 32..37 = 3600..7200 s, 60-120 min)
    starts = meta["FrameTimesStart"]
    durs = meta["FrameDuration"]
    late_indices = [i for i, t in enumerate(starts) if t >= 3600]
    assert late_indices == [32, 33, 34, 35, 36, 37]

    pet4d_img = nib.load(str(in_dir / "pet4d.nii.gz"))
    pet_affine = pet4d_img.affine.astype(np.float64)
    late_sum = np.zeros(pet4d_img.shape[:3], dtype=np.float64)
    total_dur = 0.0
    for idx in late_indices:
        frame = np.asarray(pet4d_img.dataobj[..., idx], dtype=np.float64)
        late_sum += frame * durs[idx]
        total_dur += durs[idx]
    pet_static = (late_sum / total_dur).astype(np.float32)

    t1_img = nib.load(str(in_dir / "T1.mgz"))
    t1_data = np.asarray(t1_img.get_fdata(), dtype=np.float32)
    t1_affine = t1_img.affine.astype(np.float64)

    parc_img = nib.load(str(in_dir / "aparc+aseg.mgz"))
    parc_raw = np.asarray(parc_img.dataobj, dtype=np.int32)
    parc_grouped = group_freesurfer_labels(parc_raw)

    # 2. Coarse-to-fine 6-DOF rigid NMI registration: map T1 RAS -> PET RAS
    # Compute brain center of mass in both spaces for initial translation
    t1_brain_ijk = np.argwhere(parc_grouped > 0)
    t1_com_ras = (t1_affine[:3, :3] @ t1_brain_ijk.mean(axis=0)) + t1_affine[:3, 3]

    pet_thresh = np.percentile(pet_static[pet_static > 0], 60.0)
    pet_brain_ijk = np.argwhere(pet_static > pet_thresh)
    pet_com_ras = (pet_affine[:3, :3] @ pet_brain_ijk.mean(axis=0)) + pet_affine[:3, 3]
    init_shift = pet_com_ras - t1_com_ras

    # Build a 4 mm coarse grid and 2 mm fine grid in PET space covering the head
    pet_inv = np.linalg.inv(pet_affine)
    t1_inv = np.linalg.inv(t1_affine)

    def make_stage_grid(step_mm: float):
        # Bounding box around PET COM (+/- 96 mm X, +/- 112 mm Y, +/- 96 mm Z)
        half = np.array([96.0, 112.0, 96.0])
        origin = pet_com_ras - half
        shape = tuple(int(np.ceil(2 * h / step_mm)) for h in half)
        aff = np.diag([step_mm, step_mm, step_mm, 1.0])
        aff[:3, 3] = origin
        # Resample PET onto this grid once
        vox_map = pet_inv @ aff
        pet_grid = affine_transform(pet_static, vox_map[:3, :3], offset=vox_map[:3, 3], output_shape=shape, order=1, mode="constant", cval=0.0)
        mask = pet_grid > np.percentile(pet_grid[pet_grid > 0], 10.0)
        return aff, shape, pet_grid, mask

    params = np.array([init_shift[0], init_shift[1], init_shift[2], 0.0, 0.0, 0.0], dtype=np.float64)
    nmi_before = None

    for step_mm, ftol in [(4.0, 1e-3), (2.0, 5e-4)]:
        grid_aff, grid_shape, pet_grid, reg_mask = make_stage_grid(step_mm)

        def eval_nmi(p):
            # M maps T1 RAS -> PET RAS, so inv(M) maps PET RAS -> T1 RAS
            M = euler_rigid_matrix(p, t1_com_ras)
            vox_to_t1 = t1_inv @ np.linalg.inv(M) @ grid_aff
            t1_moved = affine_transform(t1_data, vox_to_t1[:3, :3], offset=vox_to_t1[:3, 3], output_shape=grid_shape, order=1, mode="constant", cval=0.0)
            return nmi_loss(pet_grid, t1_moved, reg_mask, bins=48)

        if nmi_before is None:
            nmi_before = -eval_nmi(params)
        res = minimize(eval_nmi, params, method="Powell", options={"xtol": 1e-2, "ftol": ftol, "maxiter": 60})
        params = res.x
        print(f"Stage {step_mm} mm: NMI={-res.fun:.5f} params={np.round(params, 4)}")

    M_final = euler_rigid_matrix(params, t1_com_ras)
    nmi_after = -res.fun

    # 3. Build tight 2.0 mm isotropic cropped bounding box around the registered brain (+12 mm margin for PSF)
    brain_ras_in_pet = (M_final[:3, :3] @ ((t1_affine[:3, :3] @ t1_brain_ijk.T) + t1_affine[:3, 3:4])) + M_final[:3, 3:4]
    bb_min = np.floor(brain_ras_in_pet.min(axis=1) - 12.0)
    bb_max = np.ceil(brain_ras_in_pet.max(axis=1) + 12.0)
    step = 2.0
    out_shape = tuple(int(np.ceil((bb_max[i] - bb_min[i]) / step)) for i in range(3))
    out_affine = np.diag([step, step, step, 1.0])
    out_affine[:3, 3] = bb_min

    # Resample PET (trilinear) and grouped FreeSurfer parcellation (nearest-neighbor) onto out_affine
    vox_to_pet = pet_inv @ out_affine
    pet_out = affine_transform(
        pet_static,
        vox_to_pet[:3, :3],
        offset=vox_to_pet[:3, 3],
        output_shape=out_shape,
        order=1,
        mode="constant",
        cval=0.0,
    ).astype(np.float32)
    pet_out = np.maximum(pet_out, 0.0)

    vox_to_t1 = t1_inv @ np.linalg.inv(M_final) @ out_affine
    parc_out = affine_transform(
        parc_grouped,
        vox_to_t1[:3, :3],
        offset=vox_to_t1[:3, 3],
        output_shape=out_shape,
        order=0,
        mode="constant",
        cval=0,
    ).astype(np.int16)

    # Save clean NIfTI-1 files with scrubbed descrip and exact sform/qform
    pet_nii = nib.Nifti1Image(pet_out, out_affine)
    pet_nii.set_data_dtype(np.float32)
    pet_nii.header["scl_slope"] = 1.0
    pet_nii.header["scl_inter"] = 0.0
    pet_nii.header["descrip"] = b"OpenNeuro ds001421 sub-01 HRRT late mean PET (60-120m, Bq/mL)"
    pet_nii.set_qform(out_affine, code=1)
    pet_nii.set_sform(out_affine, code=1)
    nib.save(pet_nii, str(out_dir / "ds001421_sub01_hrrt_pet.nii.gz"))

    parc_nii = nib.Nifti1Image(parc_out, out_affine)
    parc_nii.set_data_dtype(np.int16)
    parc_nii.header["scl_slope"] = 1.0
    parc_nii.header["scl_inter"] = 0.0
    parc_nii.header["descrip"] = b"OpenNeuro ds001421 sub-01 registered 8-region FreeSurfer parcellation"
    parc_nii.set_qform(out_affine, code=1)
    parc_nii.set_sform(out_affine, code=1)
    nib.save(parc_nii, str(out_dir / "ds001421_sub01_hrrt_parc.nii.gz"))

    render_qc_png(pet_out, parc_out, out_dir / "registration_qc.png")

    region_names = {
        "0": "Background",
        "1": "Cerebral Cortex",
        "2": "White Matter",
        "3": "Striatum",
        "4": "Thalamus",
        "5": "Hippocampus & Amygdala",
        "6": "Cerebellum",
        "7": "Brainstem",
    }
    region_summary = {}
    for lbl in range(8):
        m = parc_out == lbl
        region_summary[region_names[str(lbl)]] = {
            "label": lbl,
            "voxels": int(m.sum()),
            "rawMeanBqMl": float(pet_out[m].mean()) if m.any() else 0.0,
        }

    report = {
        "sourceDataset": "OpenNeuro ds001421 v1.4.1 (doi:10.18112/openneuro.ds001421.v1.4.1, CC0)",
        "scanner": meta["ManufacturersModelName"],
        "tracer": "[11C]SB207145",
        "units": meta["Units"],
        "lateFrames": late_indices,
        "lateWindowSeconds": [starts[late_indices[0]], starts[late_indices[-1]] + durs[late_indices[-1]]],
        "outputShape": list(out_shape),
        "voxelSizeMm": [step, step, step],
        "nmiBefore": round(float(nmi_before), 5),
        "nmiAfter": round(float(nmi_after), 5),
        "rigidParamsMmRad": [round(float(x), 6) for x in params],
        "rigidT1ToPetMatrix": np.round(M_final, 6).tolist(),
        "regions": region_summary,
    }
    (out_dir / "registration_meta.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
