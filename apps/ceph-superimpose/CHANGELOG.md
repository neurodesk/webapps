# ceph-superimpose

## 0.1.20261230

### Minor Changes

- a4dce63: Add Wave 3 dental cephalometrics, growth superimposition, skeletal maturation, soft-tissue profile, and dental age web applications (`cbct-ceph`, `pa-ceph`, `ceph-superimpose`, `cvm-staging`, `soft-profile`, `dental-age`), plus Siddon CBCT-to-DRR cephalogram projection and synthetic Wave 3 phantoms in `@neurodesk/dental-core`.

### Patch Changes

- 6a37bff: Add deterministic label collision avoidance to the shared 2D dental viewer, align clinical starter landmarks on seven 2D radiograph apps (`cvm-staging`, `bone-level`, `canal-curvature`, `ceph-tracer`, `soft-profile`, `dental-age`, `mandible-indices`), and fix result view routing, report table classes, and load progress state in `root-resorption` and `smile-design`.
- 81c0361: Fix 2D dental landmark interaction, calibration, display, and review provenance:

  - Place the active landmark on clicks/taps near existing markers (with a larger touch/pen slip threshold) while still allowing any placed or template marker to be dragged directly (`@neurodesk/dental-core` 2D viewer and `ceph-superimpose`).
  - Track whether default template landmarks, contact handles, calibration bar endpoints, and tooth stages were reviewed across the 2D dental apps, surfacing untouched template positions in status, reports, CSVs, and provenance JSON and preventing an untouched calibration bar in `bitewing-overlap` from fabricating millimetre calibration.
  - Reset manual px/mm scale and tooth ID when loading a new radiograph in `canal-curvature` so DICOM pixel spacing is not overridden by an earlier film.
  - Preserve anisotropic DICOM row/column pixel spacing in `@neurodesk/dental-core` (including when combined with a manual scale or 2-point ruler) and apply per-axis physical scaling in `ceph-tracer`, `canal-curvature`, and `ceph-superimpose` with an explicit anisotropy warning.
  - Clear stale results in `root-resorption` on landmark placement, clear, and scale edits, and report out-of-range mm/px errors visibly in both `root-resorption` and `smile-design`.
  - Use rotation-invariant turning sense to detect mirrored cephalogram pairs in `ceph-superimpose`, preserve untouched guides and record horizontal T2 flips in reports/CSV/JSON, prefer S–N for neutral uncalibrated scale warnings, auto-window 16-bit PNGs with outlier-resistant percentiles, and apply DICOM windows consistently to `MONOCHROME1` images.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 810f1a9: Keep small touch and pen slips from shifting dental landmarks or panning the image. Show the bitewing ruler length in millimetres only when the ruler sets the scale. Warn when cephalograms lack a third point to check for mirroring, reject undefined rotations and explain how horizontal and vertical scales are calculated. Ask for a manual midline when a turned jaw makes automatic tooth numbering unreliable.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [6a37bff]
- Updated dependencies [86a4b26]
- Updated dependencies [1280a29]
- Updated dependencies [a4dce63]
- Updated dependencies [0a6c099]
- Updated dependencies [5db8eda]
- Updated dependencies [a72c04c]
- Updated dependencies [81c0361]
- Updated dependencies [33203b6]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [810f1a9]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/dental-core@0.2.0

## 0.0.20261216

### Patch Changes

- Add a verified online example from the original publisher. Keep measured inputs separate from editable estimates and offline bundles.

## 0.0.20261215

### Patch Changes

- Use local files while a suitable, redistributable public example is unavailable. Keep simulated files in regression tests only.
