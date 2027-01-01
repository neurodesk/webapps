# limbstack

## 0.2.20270101

### Patch Changes

- @neurodesk/musclemap@1.5.20270101
- @neurodesk/limbstack@0.2.20270101

## 0.2.20261230

### Patch Changes

- dad41e6: Fix edge-case handling across segmentation and image quality-control apps:

  - **SynthSeg**: require Hounsfield air and soft-tissue bands (including zero-padded full and clipped CTs) before auto-enabling CT mode so MRI scans with negative interpolation undershoot are not clipped to 0–80 HU, and report in the status bar when CT mode is enabled automatically.
  - **Spinal Cord Toolbox**: validate morphometry slice indices against the cord mask's superior-inferior slice count before running (locking controls during header validation so superseded runs cannot publish), fail clearly when a morphometry CSV has no numeric metrics, and prefix downloaded masks with the input file stem.
  - **BrainQCNet**: replace non-finite (NaN/Inf) voxels with zero during foreground cropping with an analysis-log warning instead of turning affected slices black, and validate areas-per-axis limits immediately after cropping before model download or slice classification.
  - **BrowserQC**: reject 4D multi-volume and non-scalar images at load with a clear message, replace non-finite (NaN/Inf) float voxels with 0 in calculation data with a status and log warning (refusing all-non-finite or zero-contrast images immediately), forward the last line of MindGrab's error log on worker failure, and explain that tissue-composition CSF is the brain-mask remainder outside GM and WM while `csf.nii` exports ventricles only.
  - **Brain2Print**: reject 4D multi-volume and RGB/complex NIfTI-1 and NIfTI-2 images at load and before segmentation with a clear message.
  - **LimbStack**: warn in the status bar, analysis log, seam notes, and metrics table when stitched stations leave a slice gap, and refuse 4D series missing `.bval`/`.bvec` files instead of finishing with zero outputs.
  - **MuscleMap**: catch per-scan segmentation errors so completed segmentations stay listed and downloadable, name the failing file, and continue processing remaining scans.
  - **SeedSeg**: reorient nnU-Net v2 inputs to canonical axial LAS order from the NIfTI affine before inference and map probabilities back to the input voxel grid so marker detection does not depend on stored axis order.
  - **Brainchomp**: detect rodent scans whose physical field of view looks ×10 human-scaled, warn with a one-click option to divide voxel sizes by 10 (preserving and scaling qform/sform transforms), and allow explicit large-FOV overrides in the UI, CLI, and automation contract.

- 0cdbddf: A muscle's fibres no longer change when you erase or add another muscle. Because each muscle now has its own fixed starting points, fibre measurements differ from earlier versions: median lengths by a few percent, and tortuosity by more where a single looping fibre dominates the average. With the MuscleMap leg and forearm models, the label editor shows bones by name (such as "Tibia (L)") instead of as a number.
- 471dbe8: Muscle labels can now be edited on the calf example; a rounding difference between the label and image positions kept the editor from opening. With "Track muscle fibres" off, applying a label edit updates the labels and metrics without tracking fibres, and "Re-run tractography" is unavailable. A muscle you erased stays in the label editor under its name, so you can paint it again.
- 528b527: The metrics table now reports the median tortuosity of each muscle's fibres instead of the average, so a few looping fibres no longer distort it. The column is renamed from `Tortuosity` to `Tortuosity_median`, and its values are not comparable with earlier exports.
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
- Updated dependencies [a72c04c]
- Updated dependencies [a7ab259]
- Updated dependencies [0bc3260]
- Updated dependencies [f228c74]
- Updated dependencies [95a7309]
- Updated dependencies [dad41e6]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [f086c1c]
- Updated dependencies [ba3de9b]
- Updated dependencies [72f6ae1]
- Updated dependencies [ee5d6b6]
- Updated dependencies [da995a7]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [149b107]
- Updated dependencies [c35b57d]
- Updated dependencies [0cdbddf]
- Updated dependencies [75bf99f]
- Updated dependencies [471dbe8]
- Updated dependencies [528b527]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
- Updated dependencies [85025fb]
- Updated dependencies [7212d77]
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
- Updated dependencies [b665dca]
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
  - @neurodesk/shoreline@0.3.0
  - @neurodesk/degibbs@0.5.20261230
  - @neurodesk/sdc@0.9.20261230
  - @neurodesk/greedy@0.11.20261230
  - @neurodesk/limbstack@0.2.20261230
  - @neurodesk/musclemap@1.5.20261230
  - @neurodesk/dwidenoise@0.5.20261230

## 0.2.20261225

### Patch Changes

- 99971ab: Muscle label edits now stay in use for later runs of the same study, as body mask edits already did. Before, pressing Process limb stacks or applying a body mask edit replaced them with the original labels, and cancelling the re-tracking discarded them. The status bar says that they are kept after a cancelled or failed re-tracking. If you change the muscle segmentation setting or the added files, or switch to or from the arm, the next run does not use the edits and says so. Masks whose names contain words such as `registered` or `axial`, for example `GM_L_registered`, are now recognised as left or right.
- Updated dependencies [99971ab]
- Updated dependencies
  - @neurodesk/limbstack@0.2.20261225
  - @neurodesk/sdc@0.9.20261225
- Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- LimbStack removes Gibbs ringing on up to four workers instead of one thread, with the same results. The Degibbs app and LimbStack now share the worker pool in `@neurodesk/degibbs/pool`.
- 1e9e9c5: Mask edits are no longer lost: while an edit is open, a run, download, new study or TractStudio handoff cannot start until you apply or cancel it. Left and right masks of one muscle, such as `left_GM` and `right_GM`, now give separate results (`GM_L`, `GM_R`) instead of overwriting each other. Loading a new study now clears the report, tracts and pending result views of the previous one. A study without diffusion images no longer offers a label edit that it could not apply, and the study stays locked while masks or transforms are read. When separate masks and a label map are both loaded, only the masks are used and shown.
- 5e40942: Show "Preparing outputs…" in LimbStack while a run writes its files, and report completion only when they can be viewed and downloaded. Results appear sooner because the ZIP bundle is built when you download it instead of on every run, and the inputs of the eddy correction are no longer compressed.
- Fix MSK webapp audit defects: pass the full discrete 28-ROI muscle colormap into NiiVue's drawing layer during `limbstack` mask editing, display the segmented muscle overlay with active result highlighting after processing, and add full MuscleMap thigh/pelvis label names and automatic anatomy detection; drive `footer#status` via `ProgressManager` on example loads and keep the example info icon inline in `musclemap`; clamp `maxOffResonanceHz` cleanly to the uniform-TE Nyquist half-period with periodic ICM wrapping and an informational note/hint in `dixon-fat`; and prevent `carotid-flow` sidebar metrics (`PI`) from wrapping mid-number.
- Updated dependencies [1e9e9c5]
- Updated dependencies [5e40942]
- Updated dependencies
- Updated dependencies [eddfa77]
- Updated dependencies [4b9b3de]
  - @neurodesk/limbstack@0.2.20261225
  - @neurodesk/sdc@0.9.20261225

## 0.2.20261223

### Patch Changes

- Mark LimbStack's optional `segmentation` scanner input as `"kind": "volume"` so multi-series MRI studies assign uniquely on PRIDE and SIGNAWorks.

## 0.2.20261222

### Patch Changes

- Updated dependencies
  - @neurodesk/musclemap@1.5.20261222
  - @neurodesk/limbstack@0.2.20261222

## 0.2.20261220

### Patch Changes

- @neurodesk/sdc@0.8.20261220
- @neurodesk/limbstack@0.2.20261220

## 0.2.20261219

### Minor Changes

- 359c55d: Add LimbStack MRI (`catalog: msk`) for multi-stack lower-limb and upper-limb MRI postprocessing: world-space FSE resampling and Z-stitching, dual-echo UTE divided echo subtraction (dES) tendon mapping, AP/PA DTI preprocessing (mrdegibbs, PyHySCO, Shoreline, Greedy registration, WLS tensor fit, Stejskal-Tanner common-b-table synthesis), MuscleMap segmentation, deterministic `Tensor_Det` per-muscle fibre tractography (.tck/.vtk/.trx), and quantitative metrics reporting.

### Patch Changes

- @neurodesk/sdc@0.7.20261219
- @neurodesk/limbstack@0.2.20261219
- @neurodesk/sdc@0.7.20261219
- @neurodesk/limbstack@0.2.20261219
- 01f30e4: Add semi-automatic editable limb compartment body masking and fix two live-browser issues found during real multi-stack validation:
  - Generate an automatic whole-limb compartment body mask from stitched FSE (scaled Otsu thresholding + 2D slice hole-filling + 3D largest connected component, benchmarked at >0.99 Dice vs manual 3D Slicer masks), expose it in the Output list with the interactive MaskEditor for manual touch-ups, and apply it across UTE dES background suppression and DTI processing/synthesis.
  - Serve the MuscleMap whole-body v1.4 ONNX checkpoint from Hugging Face (`neurodeskorg/webapps`) with browser CORS support instead of GitHub Releases.
  - Register the NiiVue WebMCP adapter after `registerAppAutomation` with the `(id, adapter)` signature so viewer attachment never resets `nv`, migrate all NiiVue 1.0 calls (`removeMesh`, `setColormapLabel`, `setVolume`, `saveBitmap`, `locationChange`, `MaskEditor` callbacks), and render MuscleMap 8000-series labels using an exact per-ROI RGB colormap matching the label legend.
- Updated dependencies [01f30e4]
- Updated dependencies [359c55d]
- Updated dependencies
- Updated dependencies
  - @neurodesk/limbstack@0.2.20261219
  - @neurodesk/degibbs@0.5.20261219
  - @neurodesk/dwidenoise@0.5.20261219
  - @neurodesk/musclemap@1.5.20261219
  - @neurodesk/sdc@0.7.20261219

## 0.1.20261216

### Patch Changes

- Keep only public, measured inputs in the example menu and offline inventory.
  - @neurodesk/limbstack@0.1.20261216

## 0.1.20261213

### Patch Changes

- Stitch overlapping slabs from the public s0175 thigh MRI with its predicted labels.
  - @neurodesk/limbstack@0.1.20261213
  - @neurodesk/sdc@0.6.20261213

## 0.1.20261212

### Patch Changes

- Send reconstructed TCK streamlines and the FA map to TractStudio.
  - @neurodesk/limbstack@0.1.20261212
  - @neurodesk/sdc@0.6.20261212
