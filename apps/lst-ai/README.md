# LST-AI

Segment and label multiple sclerosis (MS) lesions from paired T1-weighted and FLAIR MRI scans,
locally in the browser or from the command line, porting [CompImg/LST-AI](https://github.com/CompImg/LST-AI)
(`v2.0.0-data`, MIT).

## Pipeline

1. Harmonizes NIfTI `qform` and `sform` affines (`CompImg/LST-AI#44`).
2. Rigidly registers T1 to MNI152 and FLAIR to MNI152 T1 (6-DOF NMI via `@neurodesk/greedy` in WebAssembly).
3. Removes the skull on MNI152 T1 with `@neurodesk/synthstrip` (unless inputs are marked already skull-stripped).
4. Crops to `192³`, clips intensities inside the brain mask to `[0.5, 99.5]` percentiles, and scales to `[0, 1]`.
5. Runs the 3-model LST-AI 3D U-Net ensemble (`mdlA`, `mdlB`, `mdlC`, stored as float16 ONNX, 85 MB total) — or the fast single model (`mdlB`, 21 MB) — on WebGPU (`@neurodesk/runtime-support/gpu-unet`) with automatic streamed CPU/WASM fallback (`@neurodesk/runtime-support/streamed-onnx`).
6. Thresholds probabilities, optionally filters small 18-connected lesions (mm³), classifies lesions into 2017 McDonald criteria regions (Periventricular, Juxtacortical, Subcortical, Infratentorial) using the MNI anatomical mask or `@neurodesk/synthseg`, and warps all outputs back to native FLAIR space.

## Command line

```sh
lst-ai --t1 T1w.nii.gz --flair FLAIR.nii.gz --output results
lst-ai download-models
lst-ai self-check
```

See [`packages/lst-ai/README.md`](../../packages/lst-ai/README.md) for CLI options.
