# @neurodesk/aurora

## 0.2.20261226

### Minor Changes

- 0fd4a6d: Add the AURORA brain metastasis segmentation webapp (`BrainLesion/AURORA` v0.2.7, `t1c-o_best`) backed by `@neurodesk/aurora` over ONNX Runtime Web (WebGPU with automatic threaded WASM CPU fallback), including two-region metastasis label maps (peritumoral oedema + metastasis enhancing/necrosis), binary channel masks, 26-connected metastasis lesion counting, volume TSV export, pinned BraTS-MET T1c example, and WebMCP automation.
- 8e8d6cf: Accept ordinary full-head MRI scans (NIfTI and DICOM, skull on, any orientation and voxel size) in both the AURORA and GlioMODA web apps and command lines via the shared `@neurodesk/brats-preprocess` package: rigid alignment to the SRI24 template, skull stripping with SynthStrip (default), MindGrab, or BET, calibrated registration quality checks, and mapping segmentations, brain mask, and volumes back onto the original scan grid. Already skull-stripped SRI24-grid inputs remain byte-identical in `auto` mode. GlioMODA also adds `--sequences` to require an explicit sequence combination on the command line and scanner descriptor.

  Notice: Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask. An empty result does not exclude disease. Research use only, not for diagnosis.

### Patch Changes

- Updated dependencies [8e8d6cf]
  - @neurodesk/brats-preprocess@0.2.0
