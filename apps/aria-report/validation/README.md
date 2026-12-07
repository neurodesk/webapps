# ARIA Report Validation & Benchmarks

## 1. SHIVA-CMB v5 ONNX Conversion & TensorFlow Parity

Upstream model: `pboutinaud/SHIVA_CMB` v5 (`ResUnet3D-8.7.2-1.5`, 5-fold TensorFlow SavedModel archive `SWI-CMB.zip`, SHA-256 `049b195db23129917bf55e587739e645b70e9346bd0aeb032aa351aa8e212839`, license **CC BY-NC-SA 4.0**).

Converted with [`packages/aria-report/scripts/export_shiva_cmb.py`](../../../packages/aria-report/scripts/export_shiva_cmb.py):
- Mixed float16 compute promoted to float32 while storing weights (`>= 1024` elements) as float16 with `Cast(to=FLOAT)`.
- All 7 asymmetric stride-2 3D `Conv` nodes rewritten with `ConstantOfShape` + `Concat` so every 3D `Conv` has strictly symmetric padding.
- All 14 3D `ConvTranspose` nodes rewritten into mathematically equivalent WebGPU-safe polyphase `Conv` + depth-to-space graphs (weights stored in fp16, compute executed in fp32 vs mixed fp16 in TensorFlow).
- Browser preprocessing adapts `SHiVAi` (RAS 1 mm isotropic crop `[160, 214, 176]` centered on the SynthStrip brain mask with +5-voxel superior margin and masked P99/1.3 scaling) using linear resampling on a world-aligned grid rather than `SHiVAi`'s cubic conform step; default component filter is `minVoxels = 3`.

### Measured results (Fold 0, `1 × 160 × 214 × 176 × 1` float32)

| Metric | Measured value |
|---|---|
| ONNX file size per fold | **18.79 MB** (`18,789,635` bytes) |
| TensorFlow SavedModel vs ONNX Runtime mean abs diff | **`7.255 × 10⁻⁸`** |
| TensorFlow SavedModel vs ONNX Runtime P99.99 abs diff | **`2.664 × 10⁻¹⁵`** |
| ONNX Runtime CPU wall time (native) | **4.36 s** (vs 21.82 s in TensorFlow CPU) |
| `onnxruntime-web` WASM (single-threaded) wall time | **33.64 s** |
| `onnxruntime-web` WASM peak RSS | **2.33 GiB** (fits comfortably inside 4 GiB 32-bit WASM linear memory) |
| Peak FP32 activation tensor (`[1, 8, 160, 214, 176]`) | **183.9 MiB** (below WebGPU 256/512 MiB storage limits) |

## 2. Proxy Brain MRI Checks

> **Important limitation:** No real, publicly licensed anti-amyloid therapy ARIA MRI dataset (longitudinal or single-timepoint) exists. The checks below verify software correctness and proxy sensitivity/specificity only and do **not** establish clinical accuracy on real ARIA-E, ARIA-H, or superficial siderosis.

| Case | Source & License | Measured SHIVA-CMB v5 Fold 0 result (threshold 0.5) |
|---|---|---|
| Real healthy aging 3T T2\*-GRE (`sub-HML0096` `ses-01`, echo 4, TE 18.44 ms) | OpenNeuro `ds007522` (CC0) | `2` voxels `> 0.5` across full brain (`max_prob = 0.8807`), `0` false positives at `>= 3` voxels |
| Synthetic longitudinal ARIA demo — baseline T2\* (1 injected baseline CMB) | Built by `packages/aria-report/validation/make_synthetic_example.py` from `ds007522` (CC0) | **1 / 1** microbleed detected (`89` voxels, `max_prob = 1.0000`), `0` false positives |
| Synthetic longitudinal ARIA demo — follow-up T2\* (1 persistent + 2 new CMBs + 1 cSS arc) | Same | **3 / 3** microbleeds detected (`93`, `112`, `96` voxels, all `max_prob = 1.0000`), `0` false positives; cSS arc excluded from CMB detections and surfaced as cortical-shell cSS candidate |

## 3. Offline Unit Tests

Pure core algorithms (`packages/aria-report/test/grade.test.js`, `packages/aria-report/test/pipeline.test.js`) verify:
- Every exact FDA PI Table 5 boundary (ARIA-E `< 5 cm`, `5–10 cm`, `> 10 cm` with/without gyral swelling and sulcal effacement; ARIA-H microhemorrhages `0`, `1–4`, `5–9`, `>= 10` + `> 10 mm` macrohemorrhage exclusion; ARIA-H superficial siderosis `0`, `1`, `2`, `> 2`, unreviewed candidates excluded, Leqembi vs Kisunla wording).
- Barkhof ARIA-E Grand Total Score (BGTS, 0–60) across all 12 regions.
- Anisotropic, oblique, and reflected affine phantom morphometry and longitudinal ARIA-E chronic-WMH exclusion.
- Longitudinal cortical-shell superficial siderosis vein subtraction.
