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

- Place the active landmark on clicks/taps near existing markers (with a larger touch/pen slip threshold) while still allowing any placed or template marker to be dragged directly (`@neurodesk/dental-core` 2D viewer and `ceph-superimpose`).
- Track whether default template landmarks, contact handles, calibration bar endpoints, and tooth stages were reviewed across the 2D dental apps, surfacing untouched template positions in status, reports, CSVs, and provenance JSON and preventing an untouched calibration bar in `bitewing-overlap` from fabricating millimetre calibration.
- Reset manual px/mm scale and tooth ID when loading a new radiograph in `canal-curvature` so DICOM pixel spacing is not overridden by an earlier film.
- Preserve anisotropic DICOM row/column pixel spacing in `@neurodesk/dental-core` (including when combined with a manual scale or 2-point ruler) and apply per-axis physical scaling in `ceph-tracer`, `canal-curvature`, and `ceph-superimpose` with an explicit anisotropy warning.
- Clear stale results in `root-resorption` on landmark placement, clear, and scale edits, and report out-of-range mm/px errors visibly in both `root-resorption` and `smile-design`.
- Use rotation-invariant turning sense to detect mirrored cephalogram pairs in `ceph-superimpose`, preserve untouched guides and record horizontal T2 flips in reports/CSV/JSON, prefer S–N for neutral uncalibrated scale warnings, auto-window 16-bit PNGs with outlier-resistant percentiles, and apply DICOM windows consistently to `MONOCHROME1` images.
