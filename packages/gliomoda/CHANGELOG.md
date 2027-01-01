# @neurodesk/gliomoda

## 0.3.20270101

### Patch Changes

- @neurodesk/synthsr@0.7.20270101
- @neurodesk/brats-preprocess@0.2.2

## 0.3.20261230

### Patch Changes

- d8f6fea: Show the same full analysis-scope and research-use notice on every AURORA and GlioMODA result (browser UI, automation reports, CLI `qc-report.json` `notices`, and CLI stdout), including atlas-bypass and `--skull-strip none` runs: "Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask. An empty result does not exclude disease. Research use only, not for diagnosis."
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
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
- Updated dependencies [d8f6fea]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/brats-preprocess@0.2.1
  - @neurodesk/synthsr@0.7.20261230

## 0.3.20261226

### Minor Changes

- 8e8d6cf: Accept ordinary full-head MRI scans (NIfTI and DICOM, skull on, any orientation and voxel size) in both the AURORA and GlioMODA web apps and command lines via the shared `@neurodesk/brats-preprocess` package: rigid alignment to the SRI24 template, skull stripping with SynthStrip (default), MindGrab, or BET, calibrated registration quality checks, and mapping segmentations, brain mask, and volumes back onto the original scan grid. Already skull-stripped SRI24-grid inputs remain byte-identical in `auto` mode. GlioMODA also adds `--sequences` to require an explicit sequence combination on the command line and scanner descriptor.

  Notice: Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask. An empty result does not exclude disease. Research use only, not for diagnosis.

### Patch Changes

- Updated dependencies [8e8d6cf]
  - @neurodesk/brats-preprocess@0.2.0

## 0.1.7

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219

## 0.1.6

### Patch Changes

- @neurodesk/synthsr@0.6.20261124

## 0.1.5

### Patch Changes

- @neurodesk/synthsr@0.6.20261119

## 0.1.4

### Patch Changes

- Updated dependencies [9312d3a]
  - @neurodesk/synthsr@0.6.20261113

## 0.1.3

### Patch Changes

- @neurodesk/synthsr@0.6.20261111

## 0.1.2

### Patch Changes

- @neurodesk/synthsr@0.6.20261109

## 0.1.1

### Patch Changes

- @neurodesk/synthsr@0.6.20261108
