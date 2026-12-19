# lst-ai

## 0.3.20261219

### Patch Changes

- Updated dependencies [18cbb2c]
  - @neurodesk/lst-ai@0.3.20261219

## 0.2.20261219

### Minor Changes

- Add the LST-AI webapp, `@neurodesk/lst-ai` core package, and standalone offline CLI for paired T1w + FLAIR multiple sclerosis lesion segmentation and 2017 McDonald criteria anatomical region classification (Periventricular, Juxtacortical, Subcortical, Infratentorial), backed by exported native-InstanceNorm `CompImg/LST-AI` v2.0.0-data ONNX weights and extended strided Conv3D / polyphase ConvTranspose3D / Welford InstanceNorm support in `@neurodesk/runtime-support`.

### Patch Changes

- 84e03c4: Use NiiVue v1 camelCase `calMin`/`calMax` options on LST-AI overlays so sub-threshold lesion probabilities (`< 0.1`) stay transparent instead of rendering an orange bounding box, mount the mask editor toolbar, and wire the v1 `locationChange` listener.
- Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
- Updated dependencies [7ebdb11]
  - @neurodesk/synthseg@0.12.20261219
  - @neurodesk/synthsr@0.7.20261219
  - @neurodesk/lst-ai@0.2.0
