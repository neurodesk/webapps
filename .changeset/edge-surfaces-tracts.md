---
"surfannotate": patch
"tractstudio": patch
"vesselcharter": patch
"@neurodesk/vesselcharter": patch
"nesvor": patch
"mri2vid": patch
---

Fix edge-case bugs across surface, tractography, vessel, fetal reconstruction and MRI-to-video apps:

- **surfannotate**: Read FreeSurfer curv-format overlays (`.thickness`, `.sulc`, `.area`, `.curv`) in their original units without inversion or rescaling and keep finite ranges when NaN values appear; accept multi-map overlays (such as `.func.gii`) with a map index control; weld coincident vertices on STL surfaces so ROI borders trace and close; include hemisphere in surface topology keys and session checks so `fsaverage` left and right hemispheres do not share ROIs; and open FreeSurfer binary triangle surfaces that omit the optional volume-geometry footer.
- **tractstudio**: Decode and export NiBabel/DIPY multi-value TRK scalar and property fields (`name\0N`) without shifting column names; clear previous scalar summaries, along-tract charts and QC text when loading a new tractogram; and preserve source reference voxel grids across TRX-to-TRK and TRK-to-TRX conversions without an MRI while warning when a bounding-box grid must be synthesized.
- **vesselcharter** / **@neurodesk/vesselcharter**: Reject greyscale anatomical volumes when the default mask threshold (0) is untouched unless an explicit positive mask threshold is set.
- **nesvor**: Classify skull-stripped stack names containing `masked` or `unmasked` as acquisition stacks rather than masks while still recognising mask filenames.
- **mri2vid**: Clear previous start and end slice bounds when loading a new volume and keep any slice-range validation error visible.
