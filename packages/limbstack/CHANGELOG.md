# @neurodesk/limbstack

## 0.2.20261225

### Patch Changes

- 99971ab: Muscle label edits now stay in use for later runs of the same study, as body mask edits already did. Before, pressing Process limb stacks or applying a body mask edit replaced them with the original labels, and cancelling the re-tracking discarded them. The status bar says that they are kept after a cancelled or failed re-tracking. If you change the muscle segmentation setting or the added files, or switch to or from the arm, the next run does not use the edits and says so. Masks whose names contain words such as `registered` or `axial`, for example `GM_L_registered`, are now recognised as left or right.
- 1e9e9c5: Mask edits are no longer lost: while an edit is open, a run, download, new study or TractStudio handoff cannot start until you apply or cancel it. Left and right masks of one muscle, such as `left_GM` and `right_GM`, now give separate results (`GM_L`, `GM_R`) instead of overwriting each other. Loading a new study now clears the report, tracts and pending result views of the previous one. A study without diffusion images no longer offers a label edit that it could not apply, and the study stays locked while masks or transforms are read. When separate masks and a label map are both loaded, only the masks are used and shown.
- 5e40942: Show "Preparing outputs…" in LimbStack while a run writes its files, and report completion only when they can be viewed and downloaded. Results appear sooner because the ZIP bundle is built when you download it instead of on every run, and the inputs of the eddy correction are no longer compressed.
- Fix MSK webapp audit defects: pass the full discrete 28-ROI muscle colormap into NiiVue's drawing layer during `limbstack` mask editing, display the segmented muscle overlay with active result highlighting after processing, and add full MuscleMap thigh/pelvis label names and automatic anatomy detection; drive `footer#status` via `ProgressManager` on example loads and keep the example info icon inline in `musclemap`; clamp `maxOffResonanceHz` cleanly to the uniform-TE Nyquist half-period with periodic ICM wrapping and an informational note/hint in `dixon-fat`; and prevent `carotid-flow` sidebar metrics (`PI`) from wrapping mid-number.

## 0.2.20261223

### Patch Changes

- Synchronize package version with `limbstack` scanner descriptor fix.

## 0.2.20261222

## 0.2.20261220

## 0.2.20261219

### Minor Changes

- 359c55d: Add LimbStack MRI (`catalog: msk`) for multi-stack lower-limb and upper-limb MRI postprocessing: world-space FSE resampling and Z-stitching, dual-echo UTE divided echo subtraction (dES) tendon mapping, AP/PA DTI preprocessing (mrdegibbs, PyHySCO, Shoreline, Greedy registration, WLS tensor fit, Stejskal-Tanner common-b-table synthesis), MuscleMap segmentation, deterministic `Tensor_Det` per-muscle fibre tractography (.tck/.vtk/.trx), and quantitative metrics reporting.

### Patch Changes

- 01f30e4: Add semi-automatic editable limb compartment body masking and fix two live-browser issues found during real multi-stack validation:
  - Generate an automatic whole-limb compartment body mask from stitched FSE (scaled Otsu thresholding + 2D slice hole-filling + 3D largest connected component, benchmarked at >0.99 Dice vs manual 3D Slicer masks), expose it in the Output list with the interactive MaskEditor for manual touch-ups, and apply it across UTE dES background suppression and DTI processing/synthesis.
  - Serve the MuscleMap whole-body v1.4 ONNX checkpoint from Hugging Face (`neurodeskorg/webapps`) with browser CORS support instead of GitHub Releases.
  - Register the NiiVue WebMCP adapter after `registerAppAutomation` with the `(id, adapter)` signature so viewer attachment never resets `nv`, migrate all NiiVue 1.0 calls (`removeMesh`, `setColormapLabel`, `setVolume`, `saveBitmap`, `locationChange`, `MaskEditor` callbacks), and render MuscleMap 8000-series labels using an exact per-ROI RGB colormap matching the label legend.

## 0.1.20261216

## 0.1.20261213

## 0.1.20261212
