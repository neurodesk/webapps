# @neurodesk/gliomoda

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
