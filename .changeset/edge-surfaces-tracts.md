---
"surfannotate": patch
"tractstudio": patch
"vesselcharter": patch
"@neurodesk/vesselcharter": patch
"nesvor": patch
"mri2vid": patch
---

Fix edge-case bugs across surface, tractography, vessel, fetal reconstruction and MRI-to-video apps:

- **surfannotate**: Read FreeSurfer curv-format overlays (`.thickness`, `.sulc`, `.area`, `.curv`) in their original units without inversion or rescaling (using an inverted default greyscale colormap for `.curv`/`.sulc` so sulci stay dark) and keep finite ranges when NaN values appear; accept multi-map overlays (`.func.gii`, `.dscalar.nii` from both NiBabel and Workbench, multi-frame `.mgh`/`.curv`, FreeSurfer `glmin` NIfTI-1 overlays with >32,767 vertices, scaled NIfTI-2 overlays, and aligned 3D volumetric NIfTI overlays) using each file format's own declared dimensions while refusing mismatched meshes, unmatched CIFTI structures, and unsupported node-index/RGB GIfTI arrays; weld coincident vertices on STL surfaces with a typed-array hash table so ROI borders trace and close (note: sessions saved on an unwelded STL before this change cannot be reopened on the welded mesh); include hemisphere in surface topology keys and session checks (binding unnamed surfaces when a hemisphere-tagged session is imported and preserving reopened ROIs across adoption) so `fsaverage` left and right hemispheres stay separate while unnamed surfaces still share ROIs with a notice; and open FreeSurfer binary triangle surfaces that omit the optional volume-geometry footer.
- **tractstudio**: Decode and export NiBabel/DIPY multi-value TRK scalar and property fields (`name\0N`) using the parsed slot layout without shifting column names, merging separate numbered scalars (`fa_0`, `fa_1`), or truncating 20-byte names; clear previous scalar summaries, along-tract charts and QC text and update the scalar selector before mounting a new tractogram; and preserve valid non-singular source reference voxel grids across TRX-to-TRK and TRK-to-TRX conversions without an MRI while synthesizing a bounding-box grid with a warning when no valid grid is available.
- **vesselcharter** / **@neurodesk/vesselcharter**: Reject greyscale anatomical volumes when the default mask threshold (0) is untouched unless an explicit positive mask threshold is set, while accepting whole-number multi-label vessel masks (up to 32 distinct labels) with a notice that all positive labels were treated as one vessel mask.
- **nesvor**: Classify skull-stripped stack names containing `masked` or `unmasked` as acquisition stacks rather than masks while continuing to recognise mask filenames.
- **mri2vid**: Clear previous start and end slice bounds when switching to a different volume (while keeping the typed range when changing the 4D mosaic reduction on the same series) and keep any slice-range validation error visible.
