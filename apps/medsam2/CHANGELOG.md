# medsam2

## 0.3.20261230

### Minor Changes

- bef8686: Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- e08378b: Accelerate MedSAM2 slice embedding and 3D propagation with constant-folded decoder/memory ONNX graphs, lazy 3D model loading, parallel model downloads, WebGPU memory attention, debounced background slice pre-encoding, cooperative cancellation preserving sessions and embeddings, and per-phase timing logs.
- 1dc0f06: Replace the default MedSAM2 example with UPENN-GBM glioblastoma T1c MRI and TotalSegmentator CT abdomen, auto-select CT soft-tissue windowing (resetting to the detected default preset when loading a new scan) and each example's featured slice in Prompt view on load, lead with bounding-box prompting in UI guidance, warn on empty, low-confidence, tiny or fragmented 2D previews, and wire SAM 2 iterative mask-input refinement (`has_mask_input = 1`, clamped to `[-32, 32]`) for follow-up clicks and 3D propagation replay.
- f447187: Pack large ONNX weight initializers in FP16 with FP32 runtime unpacking (`Cast(f16 → f32)` folded once at session init) across all four MedSAM2 models, cutting total download and offline bundle size in half (168.0 MB → 84.3 MB; 2D cold start 135.1 MB → 67.8 MB) for both WebGPU and WebAssembly while preserving full FP32 PyTorch parity.
- 1638b6c: Fix immediate post-load visibility, workspace entry, and UX bugs across 20 neuro webapps from the catalog-wide audit:

  - **DICOM & BIDS:** open `dicompare` directly into `/workspace` (preserving handoff hashes and showing idle status notes); display discovered DICOM series immediately on load and auto-render the first converted NIfTI after conversion in `reproin`; render an immediate BIDS inventory and 3-plane slice preview on dataset load in `fastprep`; await first-series conversion and display before resolving example `onLoad` in `dicomview`; gate `Download BIDS ZIP` with a clear readiness hint and show an interactive 3-plane MRI preview alongside `Series review` in `dcm2niix`.
  - **Registration, preprocessing & DWI:** disable `#robustFov` until both images load and stop toggling it from auto-launching registration in `edgereg`; probe `navigator.gpu?.requestAdapter()` asynchronously before enabling `#useGpu` in `fireants`; compute robust percentile display windows after processing in `n4` and `degibbs`; use a transparent `clipPlaneColor` for the 3D brain cutaway in `disconnectome`; clarify the non-WebGPU MindGrab masking notice and match the `"Mask + fit tensor"` prompt in `dwi2trx`.
  - **Lesion & segmentation:** disable `#runLesionPreparationButton` and `#runFullPipelineButton` while a pipeline run is active and update `footer#status` on example/input load in `calmar`; switch back from the `Report` tab to the MRI viewer on new scan loads and hide the overlay opacity slider while viewing `Report` in `openads`; clear stale `#location` coordinates on series/slice/axis switches in `medsam2`; await `show()` before marking imports ready in `brain-extraction`; start `Advanced settings` collapsed in `white-matter-lesions`.
  - **QC, qMRI & privacy:** clear stale `#location` text, remove numbered sidebar headings/subtitle, and wire `ProgressManager` elapsed timer and cancel control in `deface`; clear stale `#location` text and add a live 10 s review countdown hint that requires both 10 s inspection and user interaction before unlocking `#rateSave` in `browserqc`; update `footer#status` on example load, make `Start QSM` the sole primary sidebar action, and surface single-echo `Start T2* & R2*` errors visibly in `#statusText` in `qsmbly`; tighten sidebar field grouping so `Fit pRF model` fits above the fold at 1440×900 in `samsrf`.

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
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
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

## 0.2.20261124

### Minor Changes

- c81eebf: Add the MedSAM2 interactive 3D medical segmentation app (`apps/medsam2`) using SAM 2.1 Hiera-Tiny (`MedSAM2_latest.pt`) exported to four opset-17 ONNX graphs with pixel-exact 2D slice prompting, bidirectional 3D memory-bank propagation, NiiVue 3-plane/3D viewing, `nd-mask-editor` refinement, NIfTI label and native-grid volumetric TSV export (honouring NIfTI spatial units and sform affine determinants), DICOM conversion, and WebMCP automation. Extend micro-sam (`apps/microsam`) with the electron-microscopy organelle model (`vit_t_em_organelles`) and 3D OME-TIFF / ImageJ TIFF Z-stack interactive segmentation with bounded per-slice embedding caching, bidirectional 3D box-projection propagation, multi-page ImageJ Z-stack label TIFF export (carrying `images`, `slices`, and spacing metadata when present), and 3D object CSV measurements.

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
