# periapical-cbct

## 0.1.20261230

### Minor Changes

- 5db8eda: Add Wave 5 dental catalogue webapps (`ceph-3d`, `cbct-ios-fuse`, `periapical-cbct`, `root-resorption`, `smile-design`, `cbct-qa`) and deterministic synthetic Wave 5 phantoms in `@neurodesk/dental-core`.

### Patch Changes

- 6a37bff: Draw ROI overlays onto the `cbct-qa` canvas and PNG export, fit `cbct-panorama` starter arch splines inside bone, seed and guard the `implant-planner` crest guide, draw 3D reference planes after `ceph-3d` runs, normalize open-shell STL winding checks in `prep-checker`, guard the missing `Follow-up T2` tab in `periapical-cbct`, label undocumented-bite TMJ spaces clearly, fix `ceph-ai`/`dental-segmentator` toolbar state and label clamping, style Wave-6 report tables and numeric headers cleanly, fix result `View` routing and load progress reset, and underlay CBCT slices in `tooth-segmentation`.
- 711a8f8: File fields now wait for dropped files and folders and load them through the same path as the picker. Replacing an input clears the previous report. Undoing a page drop can also clear a newly filled baseline or follow-up in the paired radiograph and periapical CBCT tools.
- 711a8f8: Switch between the image and report using the viewer tabs or a result's View button. Replacing a scan removes the previous report.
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

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 0252eb4: Fix 9 UI and example-workflow bugs surfaced by catalog-wide browser testing: preserve `.nd-btn-primary` hover contrast outside `.nd-section-content` (`zarro`), cap `.nd-viewer-legend` height with vertical scrolling (`limbstack`), return `depth` from `extractOrthoSlice()` (`dental-segmentator`), theme standalone `mri2vid` builds, add interactive WebGPU-to-WASM startup fallback in `syncro`, adopt `ProgressManager` + cancellation and remove legacy step numbers in `brain2print`, remove inert viewer tabs and blank-canvas flash on dataset load in `fastprep`, remove the internal `crestMmJson` leak from interactive `implant-planner` errors, and replace undefined `nd-checkbox`/`nd-checkbox-label` classes with `nd-check` across 11 apps.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [769d02d]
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
- Updated dependencies [0bc3260]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [810f1a9]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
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
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/dental-core@0.2.0

## 0.0.20261216

### Patch Changes

- Add a verified online example from the original publisher. Keep measured inputs separate from editable estimates and offline bundles.

## 0.0.20261215

### Patch Changes

- Use local files while a suitable, redistributable public example is unavailable. Keep simulated files in regression tests only.
