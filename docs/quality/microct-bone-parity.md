# Micro-CT Bone — Reference Verification & Parity

`@neurodesk/microct-bone` implements 3D trabecular and cortical micro-CT bone morphometry in pure JavaScript (Bouxsein et al. 2010, Hildebrand & Rüegsegger 1997, Odgaard & Gundersen 1993, Doube et al. 2010 / BoneJ).

## Independent verification script

Run from repository root:

```sh
python3 packages/microct-bone/validation/verify_reference.py
```

The verifier runs two suites:

1. **Suite 1 (Synthetic analytical, unpruned anisotropic oracle & cortical parity):**
   - Compares `@neurodesk/microct-bone` against a completely independent **unpruned brute-force** Python/SciPy open-ball local thickness oracle on a random anisotropic `12×11×10` grid (`13×19×27 µm`), confirming 26-neighbor triangle-inequality pruning loses nothing.
   - Verifies exact anisotropic slab thickness and replicate-padded Marching Cubes surface area (`rel err < 1e-14`).
   - Verifies a rotated elliptical cortical ring with an intracortical pore on **rectangular pixels (`15×25×20 µm`)**, independently asserting `Ct.Ar`, `Tt.Ar`, `Ma.Ar`, closed `Ct.Po`, `Imax`, `Imin`, `J`, and pore-filled 3D `Ct.Th` separately.
2. **Suite 2 (Real Xradia 17 µm human trabecular bone):**
   - Uses the pinned `bmlpl_001_trabecular_17um.nii.gz` (`BMLPL_001_REF_17_SEG_SUB.nii` from Zenodo [`10.5281/zenodo.11061947`](https://doi.org/10.5281/zenodo.11061947), CC BY 4.0, pinned at `neurodeskorg/webapps@a56002f3f742c1fbd2ab3de912b6b68c6fd495e1`, SHA-256 `95802d5363d083306b0101cc5bb27146c6c0498d58c56e496ad48734f90a8f61`).
   - Verifies voxel-by-voxel parity against SciPy EDT open-ball local thickness at the exact NIfTI header spacing (`17.409 µm`) — note that on the 100³ grid the Python reference shares the same 26-neighbor pruning and strict open-ball predicate (`1 - 16·eps`) as the JS engine, while the independent EDT is `scipy.ndimage.distance_transform_edt` and pruning exactness is established by the unpruned oracle in Suite 1.
   - Reports transparent cross-implementation comparisons at the dataset's nominal `17.59 µm` spacing against published ORMIR_XCT Python (`dt_py.nii`, `inv_dt_py.nii`) and phase-masked Scanco IPL (`DT_THICK_CONVERT.nii`, `DT_SP_CONVERT.nii`) reference maps.

## Recorded verification output

```text
=== Suite 1: Synthetic Analytical, Unpruned Anisotropic Oracle & Cortical Parity ===
Unpruned brute-force anisotropic oracle (12x11x10, 13x19x27 um): Tb.Th max diff=0.00e+00 mm, Tb.Sp max diff=0.00e+00 mm
Anisotropic slab (8 vox Z): Tb.Th=0.200000 mm, BS rel err=7.07e-15
Anisotropic rotated cortical ring (15x25x20 um): Ct.Ar=0.202500 (rel=2.74e-16), Tt.Ar=0.314625 (rel=0.00e+00), Ma.Ar=0.108375 (rel=0.00e+00), Ct.Po=1.818% (rel=0.00e+00), Imax=0.008539 (rel=1.22e-15), Imin=0.005446 (rel=2.71e-15), J=0.013984 (rel=1.61e-15), Ct.Th max diff=0.00e+00 mm

=== Suite 2: Real Xradia Micro-CT Trabecular Bone (BMLPL_001_REF_17_SEG_SUB, Zenodo 11061947) ===
Dataset: bmlpl_001_trabecular_17um.nii.gz (SHA-256 verified), shape=(100, 100, 100), header spacing=17.409 x 17.409 x 17.409 um
Header spacing (17.409 um): BV/TV=29.2911%, TV=5.2764 mm3, BV=1.5455 mm3, BS=24.8348 mm2, BS/BV=16.0689 mm-1
  Tb.Th = 0.232876 +/- 0.099777 mm (JS vs SciPy EDT local-thickness max voxel diff = 0.00e+00 mm)
  Tb.Sp = 0.607063 +/- 0.226433 mm (JS vs SciPy EDT local-thickness max voxel diff = 0.00e+00 mm)
  Tb.N(spacing-derived)=1.1906 mm-1, Tb.N*(plate)=1.2578 mm-1, chi_raw=-162, chi_edge=-171.500, beta0=7, beta2=14, Conn.D(BoneJ)=32.6928 mm-3

Nominal 17.59 um cross-implementation comparison (Zenodo 11061947):
  Tb.Th: JS=0.23455 mm | ORMIR_XCT=0.23503 mm (-0.20%) | Scanco IPL=0.20528 mm (+14.26%)
  Tb.Sp: JS=0.61276 mm | ORMIR_XCT=0.61322 mm (-0.07%) | Scanco IPL=0.55265 mm (+10.88%)

ALL REFERENCE VERIFICATION CHECKS PASSED.
```

## Notes, conventions, and known limitations

- **NIfTI header spacing vs nominal spacing:** The NIfTI qform header in `BMLPL_001_REF_17_SEG_SUB.nii` records `17.40918 × 17.40918 × 17.40927 µm`, whereas the ORMIR_XCT Zenodo description and Python outputs used nominal `17.59 µm` (~1.0% linear difference). Micro-CT Bone always reads exact physical mm spacing from the NIfTI affine.
- **ORMIR_XCT vs Scanco IPL:** At nominal `17.59 µm`, `@neurodesk/microct-bone` matches ORMIR_XCT within `-0.20%` (`Tb.Th`) and `-0.07%` (`Tb.Sp`). Both exact open-ball EDT implementations measure higher mean diameters than Scanco IPL (`+14.26%` `Tb.Th`, `+10.88%` `Tb.Sp`), consistent with known discretization and implementation differences between exact continuous Euclidean distance maps and Scanco IPL's discrete sphere-fitting routine.
- **Connectivity density volume normalization:** `Conn.D (BoneJ) = (1 - χ_edge) / TV` and `Conn.D (-χ_edge / TV)` both divide by the full stack volume `TV = n_x n_y n_z · v` following BoneJ. Note that under periodic cubical tiling, `χ_edge` is strictly additive over `(n - 1)³` dual lattice cells rather than `n³` voxels (~3% difference on a 100³ grid).
- **Spacing-derived `Tb.N`:** `Tb.N (spacing-derived) = 1 / (Tb.Th + Tb.Sp)` is reported alongside the plate-model estimate `Tb.N* = (BV/TV) / Tb.Th`; it is not Bouxsein's distance-transform mid-axis `Tb.N`.
- **Pre-masked VOI boundary bias:** When a volume is pre-masked to zero outside a VOI mask, VOI-boundary Marching Cubes cells are excluded from `BS` (eliminating artificial crop-face area) and marrow/centers are restricted to the VOI, but local `Tb.Th` and `Tb.Sp` near cut VOI faces remain biased because exterior structure is unobserved.
- **Binary Marching Cubes curvature bias:** Unsmoothed binary Lorensen & Cline Marching Cubes overestimates curved surfaces (e.g., `+6.9%` on a discrete sphere $R=12$) while recovering exact area (`rel err < 1e-14`) on axis-aligned slabs with replicate padding and exact `0` on unmasked all-bone VOIs.
- **Cortical validation scope:** Cortical mode is verified numerically on rotated anisotropic synthetic rings (with pores, multi-bone slices, breached rings, and VOI exclusions) and smoke-tested in Playwright; no real public cortical micro-CT example is bundled yet.
