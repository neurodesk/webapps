# @neurodesk/lst-ai

## 0.3.20261219

### Minor Changes

- 18cbb2c: Add MRI scanner console `scanner.json` bindings (`apps/<id>/automation.json`) and structured `--report <file>` JSON artifact reporting to 10 additional portable CLIs (`ants`, `brainchomp`, `deface`, `edgereg`, `elastix`, `fireants`, `lst-ai`, `seedseg`, `spinalcordtoolbox`, `vesselboost`) for direct drop-in reuse on Philips PRIDE and GE SIGNAWorks consoles without rebuilding.

## 0.2.0

### Minor Changes

- Add the LST-AI webapp, `@neurodesk/lst-ai` core package, and standalone offline CLI for paired T1w + FLAIR multiple sclerosis lesion segmentation and 2017 McDonald criteria anatomical region classification (Periventricular, Juxtacortical, Subcortical, Infratentorial), backed by exported native-InstanceNorm `CompImg/LST-AI` v2.0.0-data ONNX weights and extended strided Conv3D / polyphase ConvTranspose3D / Welford InstanceNorm support in `@neurodesk/runtime-support`.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
- Updated dependencies [7ebdb11]
  - @neurodesk/synthseg@0.12.20261219
  - @neurodesk/synthsr@0.7.20261219
