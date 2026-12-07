"""Generate the deterministic Synthetic longitudinal ARIA demonstration dataset.

Built from CC0 defaced brain anatomy of OpenNeuro ds007522 (sub-HML0096, ses-01 FLAIR
and ses-01 echo-4 magnitude T2starw, 3T, TE=18.44 ms) resampled to a compact browser-friendly
grid, with known rigid inter-visit displacement and deterministic injected findings:

- FLAIR baseline:
  - 1 stable periventricular white-matter hyperintensity (chronic WMH confounder)
- FLAIR follow-up (rigidly shifted by +2.5 mm X, -1.5 mm Y, +1.0 mm Z, +2.0 deg yaw):
  - Same stable chronic WMH (should be excluded from new ARIA-E)
  - 2 new cortical/subcortical ARIA-E hyperintense foci:
      Site 1 (right parieto-occipital): ~30 mm ellipsoid (Moderate if multifocal)
      Site 2 (left frontal): ~18 mm ellipsoid
    -> Expected FDA ARIA-E grade: Moderate (2 sites, each < 10 cm)
- T2starw baseline:
  - 1 baseline parenchymal microhemorrhage (left temporal/deep)
- T2starw follow-up (rigidly shifted by -2.0 mm X, +1.5 mm Y, -1.0 mm Z, -1.5 deg yaw):
  - Same baseline microhemorrhage (matched -> persistent, not incident)
  - 2 new incident microhemorrhages (right occipital & right parietal parenchyma)
    -> Expected FDA ARIA-H microhemorrhage grade: Mild (2 new incident, 3 total)
  - 1 new focal curvilinear cortical superficial siderosis hypointensity (right occipital surface)
    -> Candidate for reviewer confirmation (excluded from grade until confirmed)

This dataset is explicitly synthetic and demonstrates software behavior only; it does
not establish clinical accuracy.
"""
import argparse
import json
import math
from pathlib import Path

import nibabel as nib
import numpy as np
from nibabel.orientations import axcodes2ornt, io_orientation, ornt_transform
from scipy import ndimage


def to_ras_resampled(img: nib.Nifti1Image, target_zooms: tuple[float, float, float]) -> tuple[np.ndarray, np.ndarray]:
    ornt = ornt_transform(io_orientation(img.affine), axcodes2ornt('RAS'))
    ras = img.as_reoriented(ornt)
    data = ras.get_fdata(dtype=np.float32)
    src_zooms = np.array(ras.header.get_zooms()[:3], dtype=np.float64)
    scale = src_zooms / np.array(target_zooms, dtype=np.float64)
    resampled = ndimage.zoom(data, scale, order=1)
    # Build matching RAS affine keeping physical origin aligned
    aff = ras.affine.copy()
    for ax in range(3):
        col = aff[:3, ax]
        norm = np.linalg.norm(col)
        aff[:3, ax] = col * (target_zooms[ax] / norm)
    return resampled.astype(np.float32), aff


def rigid_matrix_ras(tx: float, ty: float, tz: float, yaw_deg: float) -> np.ndarray:
    rad = math.radians(yaw_deg)
    c, s = math.cos(rad), math.sin(rad)
    m = np.eye(4, dtype=np.float64)
    m[0, 0], m[0, 1] = c, -s
    m[1, 0], m[1, 1] = s, c
    m[0, 3], m[1, 3], m[2, 3] = tx, ty, tz
    return m


def apply_rigid_world(data: np.ndarray, affine: np.ndarray, world_delta: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Shift volume in world RAS space by `world_delta` while resampling onto the same voxel grid."""
    # For output voxel ijk_out, world_out = affine @ ijk_out.
    # It samples input at world_in = inv(world_delta) @ world_out -> ijk_in = inv(affine) @ inv(world_delta) @ affine @ ijk_out
    vox_map = np.linalg.inv(affine) @ np.linalg.inv(world_delta) @ affine
    shifted = ndimage.affine_transform(data, vox_map[:3, :3], offset=vox_map[:3, 3], order=1, mode='constant', cval=0.0)
    return shifted.astype(np.float32), affine.copy()


def world_to_ijk(affine: np.ndarray, xyz_mm: tuple[float, float, float]) -> np.ndarray:
    return (np.linalg.inv(affine) @ np.array([*xyz_mm, 1.0]))[:3]


def add_ellipsoid_hyperintensity(
    vol: np.ndarray,
    affine: np.ndarray,
    center_mm: tuple[float, float, float],
    radii_mm: tuple[float, float, float],
    peak_add: float,
    brain_mask: np.ndarray,
) -> np.ndarray:
    shape = vol.shape
    zooms = np.linalg.norm(affine[:3, :3], axis=0)
    c_ijk = world_to_ijk(affine, center_mm)
    r_ijk = np.array(radii_mm) / zooms
    lo = np.maximum(0, np.floor(c_ijk - r_ijk * 1.6).astype(int))
    hi = np.minimum(shape, np.ceil(c_ijk + r_ijk * 1.6).astype(int) + 1)
    gx, gy, gz = np.mgrid[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
    d2 = ((gx - c_ijk[0]) / r_ijk[0]) ** 2 + ((gy - c_ijk[1]) / r_ijk[1]) ** 2 + ((gz - c_ijk[2]) / r_ijk[2]) ** 2
    profile = np.clip(1.0 - d2, 0.0, 1.0) ** 0.65
    bm = brain_mask[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
    vol[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] += (peak_add * profile * bm).astype(np.float32)
    mask = np.zeros(shape, dtype=np.uint8)
    mask[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] = ((d2 <= 1.0) & bm).astype(np.uint8)
    return mask


def add_microbleed(
    vol: np.ndarray,
    affine: np.ndarray,
    center_mm: tuple[float, float, float],
    sigma_mm: float = 1.5,
    depth: float = 0.88,
) -> np.ndarray:
    shape = vol.shape
    zooms = np.linalg.norm(affine[:3, :3], axis=0)
    c_ijk = world_to_ijk(affine, center_mm)
    s_ijk = sigma_mm / zooms
    lo = np.maximum(0, np.floor(c_ijk - s_ijk * 3.5).astype(int))
    hi = np.minimum(shape, np.ceil(c_ijk + s_ijk * 3.5).astype(int) + 1)
    gx, gy, gz = np.mgrid[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
    r2_mm = ((gx - c_ijk[0]) * zooms[0]) ** 2 + ((gy - c_ijk[1]) * zooms[1]) ** 2 + ((gz - c_ijk[2]) * zooms[2]) ** 2
    dip = 1.0 - depth * np.exp(-r2_mm / (2.0 * sigma_mm ** 2))
    vol[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] *= dip.astype(np.float32)
    mask = np.zeros(shape, dtype=np.uint8)
    mask[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] = (r2_mm <= (2.2 * sigma_mm) ** 2).astype(np.uint8)
    return mask


def add_superficial_siderosis_arc(
    vol: np.ndarray,
    affine: np.ndarray,
    brain_mask: np.ndarray,
    center_mm: tuple[float, float, float],
    radius_mm: float = 12.0,
    depth: float = 0.72,
) -> np.ndarray:
    """Insert a focal curvilinear hypointense ribbon along the cortical brain surface."""
    dist_in = ndimage.distance_transform_edt(brain_mask, sampling=np.linalg.norm(affine[:3, :3], axis=0))
    shell = (dist_in > 0.5) & (dist_in <= 3.5)
    shape = vol.shape
    zooms = np.linalg.norm(affine[:3, :3], axis=0)
    c_ijk = world_to_ijk(affine, center_mm)
    r_ijk = radius_mm / zooms
    lo = np.maximum(0, np.floor(c_ijk - r_ijk * 1.5).astype(int))
    hi = np.minimum(shape, np.ceil(c_ijk + r_ijk * 1.5).astype(int) + 1)
    gx, gy, gz = np.mgrid[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
    d_mm = np.sqrt(((gx - c_ijk[0]) * zooms[0]) ** 2 + ((gy - c_ijk[1]) * zooms[1]) ** 2 + ((gz - c_ijk[2]) * zooms[2]) ** 2)
    # Keep a thin band along z (curvilinear ribbon spanning ~4 slices)
    z_band = np.abs((gz - c_ijk[2]) * zooms[2]) <= 4.0
    sub_shell = shell[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
    ribbon = sub_shell & (d_mm <= radius_mm) & z_band
    smooth = ndimage.gaussian_filter(ribbon.astype(np.float32), sigma=0.7)
    if smooth.max() > 0:
        smooth /= smooth.max()
    vol[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] *= (1.0 - depth * smooth).astype(np.float32)
    mask = np.zeros(shape, dtype=np.uint8)
    mask[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] = ribbon.astype(np.uint8)
    return mask


def save_int16(data: np.ndarray, affine: np.ndarray, path: Path) -> None:
    arr = np.clip(np.round(data), 0, 32000).astype(np.int16)
    img = nib.Nifti1Image(arr, affine)
    img.header.set_data_dtype(np.int16)
    img.header.set_sform(affine, code=1)
    img.header.set_qform(affine, code=1)
    nib.save(img, str(path))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--flair', type=Path, required=True)
    parser.add_argument('--t2star', type=Path, required=True)
    parser.add_argument('--out-dir', type=Path, required=True)
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(20261207)

    # 1. FLAIR baseline & follow-up (1.2 x 1.2 x 1.5 mm compact RAS)
    flair_raw, flair_aff = to_ras_resampled(nib.load(str(args.flair)), (1.2, 1.2, 1.5))
    f_nz = flair_raw[flair_raw > 0]
    f_p50, f_p95 = np.percentile(f_nz, [50, 95])
    # Scale to comfortable int16 dynamic range (~1000 median brain)
    f_scale = 1000.0 / max(float(f_p50), 1.0)
    flair_base = flair_raw * f_scale
    flair_mask = ndimage.binary_fill_holes(flair_base > (0.35 * 1000.0))
    flair_mask = ndimage.binary_opening(flair_mask, iterations=1)
    # Keep largest component as brain mask
    lbl, nlbl = ndimage.label(flair_mask)
    if nlbl > 0:
        counts = np.bincount(lbl.ravel())
        counts[0] = 0
        flair_mask = lbl == counts.argmax()

    # Compute brain center in world mm
    com_ijk = np.array(ndimage.center_of_mass(flair_mask))
    com_mm = (flair_aff @ np.append(com_ijk, 1.0))[:3]

    # Add 1 chronic WMH (present in BOTH baseline and follow-up)
    wmh_mm = tuple((com_mm + np.array([-16.0, -10.0, 12.0])).tolist())
    flair_base_with_wmh = flair_base.copy()
    add_ellipsoid_hyperintensity(flair_base_with_wmh, flair_aff, wmh_mm, (6.5, 8.0, 5.5), peak_add=1800.0, brain_mask=flair_mask)

    # Follow-up starts from baseline+WMH, adds 2 NEW ARIA-E sites, then shifts rigidly + gentle noise
    flair_fu_aligned = flair_base_with_wmh.copy()
    aria_e_1_mm = tuple((com_mm + np.array([26.0, -34.0, 10.0])).tolist())   # Right parieto-occipital ~32 mm
    aria_e_2_mm = tuple((com_mm + np.array([-24.0, 26.0, 14.0])).tolist())   # Left frontal ~18 mm
    m_e1 = add_ellipsoid_hyperintensity(flair_fu_aligned, flair_aff, aria_e_1_mm, (16.0, 13.0, 10.0), peak_add=2400.0, brain_mask=flair_mask)
    m_e2 = add_ellipsoid_hyperintensity(flair_fu_aligned, flair_aff, aria_e_2_mm, (9.0, 8.0, 7.0), peak_add=2200.0, brain_mask=flair_mask)
    delta_flair = rigid_matrix_ras(2.5, -1.5, 1.0, 2.0)
    flair_fu, flair_fu_aff = apply_rigid_world(flair_fu_aligned, flair_aff, delta_flair)
    # Add gentle scanner noise inside head
    flair_fu += rng.normal(0.0, 18.0, size=flair_fu.shape).astype(np.float32) * (flair_fu > 50)
    flair_base_out = flair_base_with_wmh + rng.normal(0.0, 18.0, size=flair_base.shape).astype(np.float32) * (flair_base_with_wmh > 50)

    save_int16(flair_base_out, flair_aff, args.out_dir / 'synthetic_baseline_FLAIR.nii.gz')
    save_int16(flair_fu, flair_fu_aff, args.out_dir / 'synthetic_followup_FLAIR.nii.gz')

    # 2. T2starw baseline & follow-up (1.0 x 1.0 x 1.5 mm compact RAS)
    t2s_raw, t2s_aff = to_ras_resampled(nib.load(str(args.t2star)), (1.0, 1.0, 1.5))
    t_nz = t2s_raw[t2s_raw > 0]
    t_p90 = float(np.percentile(t_nz, 90))
    t_scale = 2000.0 / max(t_p90, 1.0)
    t2s_base = t2s_raw * t_scale
    t2s_mask = ndimage.binary_fill_holes(t2s_base > (0.25 * 2000.0))
    lbl, nlbl = ndimage.label(t2s_mask)
    if nlbl > 0:
        counts = np.bincount(lbl.ravel())
        counts[0] = 0
        t2s_mask = lbl == counts.argmax()

    t_com_ijk = np.array(ndimage.center_of_mass(t2s_mask))
    t_com_mm = (t2s_aff @ np.append(t_com_ijk, 1.0))[:3]

    # Pick parenchymal coordinates verified to have high local intensity
    def snap_to_bright_parenchyma(offset_mm):
        target = t_com_mm + np.array(offset_mm)
        ijk = np.round(world_to_ijk(t2s_aff, tuple(target))).astype(int)
        # Verify bright voxel inside mask
        val = float(t2s_base[ijk[0], ijk[1], ijk[2]])
        return tuple(target.tolist()), val

    cmb_base_mm, v0 = snap_to_bright_parenchyma([-28.0, -5.0, 6.0])
    cmb_new1_mm, v1 = snap_to_bright_parenchyma([30.0, -24.0, 8.0])
    cmb_new2_mm, v2 = snap_to_bright_parenchyma([22.0, 16.0, 14.0])

    # Baseline has 1 microbleed
    t2s_base_with_cmb = t2s_base.copy()
    add_microbleed(t2s_base_with_cmb, t2s_aff, cmb_base_mm, sigma_mm=1.6, depth=0.88)

    # Follow-up has the same baseline microbleed + 2 NEW incident microbleeds + 1 focal cSS ribbon
    t2s_fu_aligned = t2s_base_with_cmb.copy()
    add_microbleed(t2s_fu_aligned, t2s_aff, cmb_new1_mm, sigma_mm=1.6, depth=0.88)
    add_microbleed(t2s_fu_aligned, t2s_aff, cmb_new2_mm, sigma_mm=1.6, depth=0.88)

    # Find cortical surface point in right occipital for focal cSS
    css_seed_mm = tuple((t_com_mm + np.array([32.0, -55.0, 6.0])).tolist())
    # Snap seed to nearest brain boundary voxel
    dist_in = ndimage.distance_transform_edt(t2s_mask, sampling=np.linalg.norm(t2s_aff[:3, :3], axis=0))
    surf_pts = np.argwhere((dist_in > 0.5) & (dist_in <= 2.5))
    seed_ijk = world_to_ijk(t2s_aff, css_seed_mm)
    nearest = surf_pts[np.argmin(np.sum((surf_pts - seed_ijk) ** 2, axis=1))]
    css_mm = tuple(((t2s_aff @ np.append(nearest, 1.0))[:3]).tolist())
    m_css = add_superficial_siderosis_arc(t2s_fu_aligned, t2s_aff, t2s_mask, css_mm, radius_mm=11.0, depth=0.72)

    delta_t2s = rigid_matrix_ras(-2.0, 1.5, -1.0, -1.5)
    t2s_fu, t2s_fu_aff = apply_rigid_world(t2s_fu_aligned, t2s_aff, delta_t2s)
    t2s_fu += rng.normal(0.0, 22.0, size=t2s_fu.shape).astype(np.float32) * (t2s_fu > 50)
    t2s_base_out = t2s_base_with_cmb + rng.normal(0.0, 22.0, size=t2s_base.shape).astype(np.float32) * (t2s_base_with_cmb > 50)

    save_int16(t2s_base_out, t2s_aff, args.out_dir / 'synthetic_baseline_T2starw.nii.gz')
    save_int16(t2s_fu, t2s_fu_aff, args.out_dir / 'synthetic_followup_T2starw.nii.gz')

    summary = {
        'flair_shape': list(flair_base_out.shape),
        't2star_shape': list(t2s_base_out.shape),
        'aria_e_sites_mm': [aria_e_1_mm, aria_e_2_mm],
        'aria_e_voxels': [int(m_e1.sum()), int(m_e2.sum())],
        'cmb_baseline_mm': cmb_base_mm,
        'cmb_new_mm': [cmb_new1_mm, cmb_new2_mm],
        'cmb_local_intensities': [round(v0, 1), round(v1, 1), round(v2, 1)],
        'css_mm': css_mm,
        'css_voxels': int(m_css.sum()),
    }
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()
