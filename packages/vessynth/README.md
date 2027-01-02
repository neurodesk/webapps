# `@neurodesk/vessynth`

Pure-JavaScript 3D vessel segmentation pipeline ported from [VesSynth](https://github.com/chiara-mauri/VesSynth) (`chiara-mauri/VesSynth@1f02f40b6d25ec062d730812073152e5f23dfc8f`, MIT).

## Exports

- `@neurodesk/vessynth`: `segmentVessels`, `planPatches`, `buildAxisReflectMap`, `buildSinePatchWeights`, `quantileNormalizePatchInPlace`, `extractPatch`, `accumulatePatch`, `applyBinaryMask`, `thresholdProbabilities`, `validatePatchConfig`
- `@neurodesk/vessynth/models`: `MODELS`, `DEFAULT_MODALITY`, `modelById`, `manifest`
- `@neurodesk/vessynth/results`: `writeProbabilityNifti`, `writeBinaryMaskNifti`, `measureVessels`, `vesselsCsv`, `compareVesselPredictions`

## Model export

All five official SegNet 3D U-Net checkpoints (`TOF`, `T2star`, `HiPCT`, `OCT`, `fibers`) are exported from the reference Neurocontainer (`vnmd/vessynth_2026.10.9:20261010`) with `scripts/export_model.py` as dynamic-shape opset-17 ONNX graphs storing convolutional weights in float16 with float32 compute (~52.6 MB each).
