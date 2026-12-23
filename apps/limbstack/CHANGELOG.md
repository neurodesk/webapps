# limbstack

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
