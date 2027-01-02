# VesSynth Native Parity Validation

Quantitative validation comparing the browser/Node ONNX pipeline (`@neurodesk/vessynth` + FP16-weight / FP32-compute opset-17 ONNX models) against the reference Neurocontainer (`vnmd/vessynth_2026.10.9:20261010`, pinning `chiara-mauri/VesSynth@1f02f40b6d25ec062d730812073152e5f23dfc8f`, PyTorch 2.4.1).

## ONNX Model Export Verification

All five official 5-level residual 3D SegNet U-Net checkpoints (26,259,649 parameters each; 105.04 MB FP32 weights; 315 MB upstream training checkpoints including optimizer state) were exported with dynamic spatial axes `(1, 1, D, H, W)` at opset 17 using `packages/vessynth/scripts/export_model.py`, storing convolutional weight initializers (>= 1024 elements) in float16 with float32 compute (~52.6 MB each):

| Modality | Upstream Checkpoint | Activation | ONNX Bytes | FP32 Max Prob Diff | FP16-Weight Max Prob Diff | FP16-Weight MAE |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `TOF` | `TOF_model69_epoch126` | LeakyReLU | 52,635,294 | 0.000078 | 0.005333 (64³) / 0.005046 (128³) | 2.65e-5 |
| `T2star` | `T2star_model23_epoch465` | LeakyReLU | 52,635,294 | 0.000333 | 0.001046 | 1.27e-5 |
| `HiPCT` | `HiPCT_model50_epoch_490` | LeakyReLU | 52,635,294 | 0.000052 | 0.005986 | 4.94e-5 |
| `OCT` | `OCT_model37_epoch260` | ReLU | 52,634,321 | 0.000763 | 0.003889 | 1.90e-6 |
| `fibers` | `axons_model3_epoch206` | LeakyReLU | 52,635,294 | 0.000082 | 0.003998 | 3.85e-5 |

## End-to-End Real-Data Parity vs Untouched Reference Container (`64/32` default preset)

Evaluated with `packages/vessynth/validation/parity.mjs` (enforcing Dice >= 0.99, MAE <= 0.002, Pearson r >= 0.999, volume ratio within 1.00 ± 0.02) against outputs produced directly by `apptainer exec /cvmfs/neurodesk.ardc.edu.au/containers/vessynth_2026.10.9_20261010/vessynth_2026.10.9_20261010.simg vessynth --patch_size 64 --step_size 32 ...` at the default threshold `0.30` with sine patch weighting enabled:

- **TOF MRA dataset:** OpenNeuro `ds003949` `sub-000` Circle-of-Willis crops (`64×64×64` primary example and `96×96×64` slab, `0.46875 × 0.46875 × 0.70 mm`, CC0).
- **T2* GRE dataset:** OpenNeuro `ds007522` `sub-HML0096` brain T2*-weighted magnitude subvolume (`64×64×64`, `0.5208 × 0.5208 × 1.80 mm`, CC0).

| Modality | Native Input & Patch Config | Pred Voxels | Ref Voxels | Physical Volume (mm³) | Dice | Prob MAE | Pearson r | Volume Ratio |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `TOF` | TOF CoW `64×64×64` (`64/32`, 27 patches, primary example) | 6,695 | 6,696 | 1,029.75 | **0.9986** | 0.00014 | **0.99998** | 0.9999 |
| `TOF` | TOF CoW `96×96×64` (`64/32`, 48 patches) | 17,004 | 16,987 | 2,615.36 | **0.9970** | 0.00022 | **0.99995** | 1.0010 |
| `T2star` | Brain T2* GRE `64×64×64` (`64/32`, 27 patches) | 2,542 | 2,546 | 1,241.21 | **0.9953** | 0.00012 | **0.99994** | 0.9984 |

## Deterministic-Quantile Engine & Weight Parity (All Five Models + `128³`)

Because upstream `cornucopia.QuantileTransform` draws a random subset of non-zero voxels per patch (`x[torch.rand_like(x) < (10000 / x.numel())]`), even repeated runs of the reference container differ slightly (repeat-run Dice ~0.983–0.998). To isolate ONNX weight and runtime accuracy from upstream quantile sampling noise, `packages/vessynth/validation/parity.mjs` also compares `@neurodesk/vessynth`'s ONNX inference directly against the container's PyTorch model on the exact same pre-normalized patch tensor (enforcing Dice >= 0.995, MAE <= 0.0005, Pearson r >= 0.9999):

| Modality | Patch Size & Test Volume | Input Scope | Pred Voxels | Ref Voxels | Dice | Prob MAE | Max Abs Diff | Pearson r | Volume Ratio |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `TOF` | `64³` on TOF CoW (`64³`) | Native modality | 9,339 | 9,337 | **0.9999** | 0.000004 | 0.00058 | **1.00000** | 1.0002 |
| `TOF` | `128³` on TOF CoW (`64³` padded to `128³`) | Native modality (dynamic shape; 1/8 native, 7/8 padding) | 17,326 | 17,241 | **0.9970** | 0.000083 | 0.04721 | **0.99998** | 1.0049 |
| `T2star` | `64³` on Brain T2* GRE (`64³`) | Native modality | 4,035 | 4,034 | **0.9994** | 0.000011 | 0.00166 | **1.00000** | 1.0002 |
| `HiPCT` | `64³` on Brain T2* GRE (`64³`) | Cross-modal weight/engine check | 7,580 | 7,576 | **0.9996** | 0.000018 | 0.01197 | **1.00000** | 1.0005 |
| `OCT` | `64³` on Brain T2* GRE (`64³`) | Cross-modal weight/engine check | 3,323 | 3,323 | **1.0000** | 0.000006 | 0.00502 | **1.00000** | 1.0000 |
| `fibers` | `64³` on TOF CoW (`64³`) | Cross-modal weight/engine check | 19,089 | 19,092 | **0.9999** | 0.000013 | 0.00122 | **1.00000** | 0.9998 |

## Validation Scope & Algorithmic Notes

1. **Modality test-data coverage:** `TOF` and `T2star` were validated end-to-end on native CC0 MRI volumes (`ds003949`, `ds007522`). Because no bundled CC0 HiPCT, OCT, or fluorescence fiber volumes are hosted in this repository yet, `HiPCT`, `OCT`, and `fibers` were verified for ONNX weight/activation/engine parity using cross-modal MRI subvolumes against the container's own PyTorch weights on identical inputs.
2. **Preset coverage:** The default `64/32` (8× overlap) preset was validated end-to-end against the container across 27-patch and 48-patch volumes; `128³` dynamic spatial execution was validated on a `128³` reflect/zero-padded patch from the `64³` TOF CoW crop (1/8 native voxels, 7/8 padding) against PyTorch and in browser WebAssembly. The multi-patch `128/64` (8× overlap) and `128/32` (64× overlap) UI presets share the same sliding-window accumulator and dynamic `128³` graph as the validated `64/32` and `128³` paths; `128/32` is not run end-to-end in CI due to CPU runtime (for example, `128/32` requires 405 patches on the `192×192×64` TOF slab).
3. **Why non-overlapping `64/64` is not offered:** Upstream multiplies each patch by a separable sine window (values down to `0.11` at boundaries) and divides by the constant `redundancy = (patchSize / stepSize)³`, assuming `patchSize / stepSize >= 2` so overlapping sine weights sum cleanly across boundaries. Without overlap (`64/64`), patch boundaries are attenuated below the `0.30` threshold and lose vessels. The webapp defaults to `64/32` (`8×` overlap) and only exposes overlapping presets (`64/32`, `128/64`, `128/32`).
4. **Deterministic quantile estimation & deliberate zero/constant-patch handling:** `@neurodesk/vessynth` uses deterministic coprime-strided subsampling over non-zero voxels (keeping roughly 20,000–39,999 samples when more than 20,000 non-zero voxels exist) so browser runs are reproducible while closely matching the reference container (end-to-end Dice `0.9953–0.9986` on `64/32`). Constant non-zero patches (`p99 - p01 <= 1e-12`, which yield `NaN` in upstream's division by `p99 - p01`) and all-zero patches are both short-circuited to zero probability. **Deliberate difference from the container:** on an all-zero patch, upstream skips `QuantileTransform` (`patch.sum() != 0`) and feeds raw zeros to the U-Net, which predicts non-zero false positives (for example, 57,935 voxels > 0.3 for `TOF` and 335 for `T2star` on a `64³` zero patch). Skipping empty patches prevents false vessels in zero-padded or skull-stripped backgrounds, so results on scans containing all-zero `64³` regions can differ from the container; none of the bundled examples has an all-zero patch.
5. **Dead-patch pruning:** Upstream slides across the full reflect-padded grid including patches that fall entirely within the zero-padded extension of axes shorter than `patchSize`. `@neurodesk/vessynth` skips patches that do not intersect `[patchSize, patchSize + origSize)`, which is mathematically identical on the unpadded output while reducing runtime and memory.
6. **Hardware WebGPU note:** All automated parity and browser checks above ran on CPU (`onnxruntime-node` and browser WebAssembly). WebGPU execution is wired with buffer-limit checks (`maxStorageBufferBindingSize` and `maxBufferSize`) and automatic fallback to WebAssembly on initialization or invalid-output errors, and has not been benchmarked on a physical GPU on this host.
