# @neurodesk/dental-core

## 0.2.0

### Minor Changes

- 86a4b26: Add the `dentalapps.sciget.org` dental imaging catalogue, `@neurodesk/dental-core`, six shared imaging tools (`also_in: [dental]`), and six Wave 1 2D dental radiograph webapps: Ceph Tracer, Mandible Indices, Bone Level, Canal Curvature, Bitewing Contact Overlap, and Dental Film Ruler.
- 1280a29: Add Wave 2 3D dental CBCT web applications (`cbct-panorama`, `canal-tracer`, `implant-planner`, `dental-airway`, `tmj-space`, `third-molar`), shared 3D CBCT volume/MPR/STL/phantom primitives in `@neurodesk/dental-core`, and the `treatment-planning` catalogue category on `dentalapps.sciget.org`.
- a4dce63: Add Wave 3 dental cephalometrics, growth superimposition, skeletal maturation, soft-tissue profile, and dental age web applications (`cbct-ceph`, `pa-ceph`, `ceph-superimpose`, `cvm-staging`, `soft-profile`, `dental-age`), plus Siddon CBCT-to-DRR cephalogram projection and synthetic Wave 3 phantoms in `@neurodesk/dental-core`.
- 0a6c099: Add Wave 4 3D intraoral scan (STL/PLY/OBJ) web applications (`arch-analysis`, `occlusion-map`, `ios-superimpose`, `prep-checker`) plus 3D mesh I/O, BVH closest-point/raycasting, Horn 3D proper rigid Kabsch/trimmed ICP, software Z-buffered 3D mesh viewer, and synthetic Wave 4 STL phantoms in `@neurodesk/dental-core`.
- 5db8eda: Add Wave 5 dental catalogue webapps (`ceph-3d`, `cbct-ios-fuse`, `periapical-cbct`, `root-resorption`, `smile-design`, `cbct-qa`) and deterministic synthetic Wave 5 phantoms in `@neurodesk/dental-core`.

### Patch Changes

- 6a37bff: Add deterministic label collision avoidance to the shared 2D dental viewer, align clinical starter landmarks on seven 2D radiograph apps (`cvm-staging`, `bone-level`, `canal-curvature`, `ceph-tracer`, `soft-profile`, `dental-age`, `mandible-indices`), and fix result view routing, report table classes, and load progress state in `root-resorption` and `smile-design`.
- 81c0361: Fix 2D dental landmark interaction, calibration, display, and review provenance:

  - Place the active landmark on clicks/taps near existing markers (with a larger touch/pen slip threshold) while still allowing any placed or template marker to be dragged directly (`@neurodesk/dental-core` 2D viewer and `ceph-superimpose`).
  - Track whether default template landmarks, contact handles, calibration bar endpoints, and tooth stages were reviewed across the 2D dental apps, surfacing untouched template positions in status, reports, CSVs, and provenance JSON and preventing an untouched calibration bar in `bitewing-overlap` from fabricating millimetre calibration.
  - Reset manual px/mm scale and tooth ID when loading a new radiograph in `canal-curvature` so DICOM pixel spacing is not overridden by an earlier film.
  - Preserve anisotropic DICOM row/column pixel spacing in `@neurodesk/dental-core` (including when combined with a manual scale or 2-point ruler) and apply per-axis physical scaling in `ceph-tracer`, `canal-curvature`, and `ceph-superimpose` with an explicit anisotropy warning.
  - Clear stale results in `root-resorption` on landmark placement, clear, and scale edits, and report out-of-range mm/px errors visibly in both `root-resorption` and `smile-design`.
  - Use rotation-invariant turning sense to detect mirrored cephalogram pairs in `ceph-superimpose`, preserve untouched guides and record horizontal T2 flips in reports/CSV/JSON, prefer S–N for neutral uncalibrated scale warnings, auto-window 16-bit PNGs with outlier-resistant percentiles, and apply DICOM windows consistently to `MONOCHROME1` images.

- 33203b6: Fix orientation, unit, tracing, and multi-series handling across the 3D dental webapps:

  - Derive axial L/R and A/P orientation letters from the volume affine (supporting both plain and typed arrays) in TMJ Joint Space and Implant Site Planner, warn when bilateral right/left condyle centres are reversed in patient space, and render anatomical RAS-aligned 3-plane slices with orientation letters in DentalSegmentator.
  - Reorder loaded CBCT volumes to RAS+ on load in CBCT Panorama, make automatic dental arch fitting invariant to voxel storage order, exterior padding, metal outliers, and grey-value offsets, exclude posterior cervical spine and soft-tissue-only gaps, and fall back with a clear manual-placement message when no continuous supported arch is found.
  - Refuse mismatched scan units near standard unit ratios (10×, 25.4×, 1000× and their inverses), withhold wear quantification and deviation maps when both scans fall outside the plausible millimetre range, and judge overlap on the smaller scan in IOS Superimpose so partial-arch scans quantify wear reliably.
  - Scale the mandibular canal search budget with voxel spacing, add an admissible A\* heuristic for high-resolution 0.25 mm CBCT scans, and stop early on unreachable solid-bone paths in Mandibular Canal Tracer.
  - Replace NaN background voxels in float NIfTI scans with the volume minimum and surface the warning on the page and in reports across dental CBCT apps while still rejecting non-finite Float32 overflow.
  - Add multi-start trimmed ICP with starting-pose preservation and alignment discrepancy warnings for surface-only CBCT-IOS Fusion.
  - Canonicalize voxel grids to RAS before tooth separation in Tooth Segmentation, estimate automatic midline from anterior arch symmetry (omitting FDI on one-sided, overcrowded, or ambiguous anterior splits), and always honor a supplied manual midline.
  - Ignore few-slice scout/localizer images with a notice when one 3D CBCT volume remains while refusing multi-series 3D DICOM selections in DentalSegmentator, CBCT-IOS Fuse, Periapical CBCT, CBCT QA, Ceph 3D, and Third Molar Risk.
  - Add an optional ROI protocol JSON file input in CBCT QA, clear stale results when a new protocol is loaded, and replace internal parameter names in visible warnings.

- 810f1a9: Keep small touch and pen slips from shifting dental landmarks or panning the image. Show the bitewing ruler length in millimetres only when the ruler sets the scale. Warn when cephalograms lack a third point to check for mirroring, reject undefined rotations and explain how horizontal and vertical scales are calculated. Ask for a manual midline when a turned jaw makes automatic tooth numbering unreliable.
- 85025fb: Preserve per-input names and checksums in dental reports for paired meshes and volumes.
- 0252eb4: Fix 9 UI and example-workflow bugs surfaced by catalog-wide browser testing: preserve `.nd-btn-primary` hover contrast outside `.nd-section-content` (`zarro`), cap `.nd-viewer-legend` height with vertical scrolling (`limbstack`), return `depth` from `extractOrthoSlice()` (`dental-segmentator`), theme standalone `mri2vid` builds, add interactive WebGPU-to-WASM startup fallback in `syncro`, adopt `ProgressManager` + cancellation and remove legacy step numbers in `brain2print`, remove inert viewer tabs and blank-canvas flash on dataset load in `fastprep`, remove the internal `crestMmJson` leak from interactive `implant-planner` errors, and replace undefined `nd-checkbox`/`nd-checkbox-label` classes with `nd-check` across 11 apps.
