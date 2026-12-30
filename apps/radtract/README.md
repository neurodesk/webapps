# RadTract

Browser-native radiomic tractometry ("Tractomics") ported from [MIC-DKFZ/radtract](https://github.com/MIC-DKFZ/radtract) (Apache-2.0). Partitions white-matter tracts into ordered along-tract parcels and extracts all 105 Original IBSI/PyRadiomics 3D features across the global tract and every parcel locally in the browser.

## Capabilities

- **Tract parcellation**:
  - **Hyperplane (SVM-RBF)**: QuickBundles bundle reduction + multi-class One-vs-One RBF-SVM trained and evaluated on 3D RAS+ world coordinates to label tract-envelope voxels (RadTract default).
  - **Centerline (nearest)**: QuickBundles tract centerline projection in world space.
  - **Geodesic (mask only)**: 26-connected 3D geodesic partitioning of single-component binary white-matter tract masks without streamlines.
  - **Existing parcel labels**: Direct feature extraction on pre-parcellated integer label NIfTIs, preserving original label IDs.
- **IBSI/PyRadiomics 3D radiomics (105 Original features)**:
  - First-order (18), Shape 3D (14, matching PyRadiomics `cShape` Marching Cubes), GLCM (22), GLRLM (16), GLSZM (16), GLDM (14), NGTDM (5) across `GLOBAL` and every parcel for one or more co-registered 3D scalar maps (FA, MD, RD, AD).
- **Visualization & exports**:
  - Parcellated tract label overlay on the diffusion scalar map in the shared NiiVue viewer.
  - Interactive along-tract feature profile chart and parcel table (`Profiles` view).
  - Downloadable parcellated NIfTI (`.nii.gz`), RadTract long-format CSV, parcel-by-feature wide CSV, full JSON report with provenance, and combined ZIP archive.

## Inputs

- Diffusion scalar map(s): 3D NIfTI (`.nii`, `.nii.gz`) or DICOM series (e.g., FA, MD, RD, AD)
- White-matter tract: TrackVis (`.trk`, `.trk.gz`), MRtrix (`.tck`), binary tract mask NIfTI, or pre-parcellated tract NIfTI
- Optional: Binary start-region mask NIfTI (parcel `P1` orientation) and binary tract envelope mask NIfTI

## Development

```bash
pnpm --filter radtract dev
pnpm --filter radtract test
pnpm --filter radtract build
pnpm --filter radtract test:e2e
```
