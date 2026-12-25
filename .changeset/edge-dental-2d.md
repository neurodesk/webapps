---
"@neurodesk/dental-core": patch
"ceph-tracer": patch
"canal-curvature": patch
"root-resorption": patch
"smile-design": patch
"ceph-superimpose": patch
"cvm-staging": patch
"soft-profile": patch
"pa-ceph": patch
"mandible-indices": patch
"bone-level": patch
"bitewing-overlap": patch
"dental-film-ruler": patch
"dental-age": patch
---

Fix 2D dental landmark interaction, calibration, display, and review provenance:

- Place the active landmark on clicks near existing markers and only grab markers after pointer drag (`@neurodesk/dental-core` 2D viewer and `ceph-superimpose`).
- Track whether default template landmarks and tooth stages were reviewed across the 11 template-initialized 2D dental apps, surfacing untouched template positions in status, reports, CSVs, and provenance JSON.
- Reset manual px/mm scale and tooth ID when loading a new radiograph in `canal-curvature` so DICOM pixel spacing is not overridden by an earlier film.
- Preserve anisotropic DICOM row/column pixel spacing in `@neurodesk/dental-core` and apply per-axis physical scaling in `ceph-tracer` so angles, skeletal class, and millimetre distances remain accurate with an explicit warning.
- Clear stale results in `root-resorption` on landmark placement, clear, and scale edits, and report out-of-range mm/px errors visibly in both `root-resorption` and `smile-design`.
- Warn on uncalibrated T1/T2 pixel-scale mismatches, refuse opposite-facing cephalograms with a horizontal T2 flip action in `ceph-superimpose`, auto-window 16-bit PNGs (including 12-bit radiographs) to their intensity range, and apply DICOM windows consistently to `MONOCHROME1` images.
