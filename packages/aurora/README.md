# `@neurodesk/aurora`

Browser and CLI inference pipeline for **BrainLes AURORA** v0.2.7 brain metastasis segmentation (`t1c-o_best`, MONAI 3D `BasicUNet`) over ONNX Runtime Web / ONNX Runtime Node, with built-in native-input BraTS/SRI24 preprocessing via `@neurodesk/brats-preprocess`.

## Pipeline contract

- **Input:** Contrast-enhanced T1 (T1c) 3D NIfTI — either an ordinary full-head scan (skull on, any orientation and voxel size) or a prepared skull-stripped `240 × 240 × 155`, `1 mm` isotropic BraTS/SRI24 atlas volume.
- **Preprocessing (`--preprocess auto|always|never`, default `auto`; `--skull-strip synthstrip|bet|mindgrab|none`, default `synthstrip`):**
  - Under `auto`, skull-stripped inputs already on the `240 × 240 × 155` 1 mm cardinal SRI24 grid bypass preprocessing for byte-identical outputs.
  - Off-grid or skull-on inputs are rigidly aligned to the SRI24 1 mm T1 template (`@neurodesk/greedy`), skull-stripped in SRI24 space (SynthStrip default, or MindGrab/BET), segmented with the unchanged AURORA model, and mapped back to the native input grid via linear probability back-projection before thresholding.
  - Under `never`, off-grid inputs are refused before inference.
- **Normalization:** `nan_to_num` followed by MONAI `ScaleIntensityRangePercentiles(lower=0.5, upper=99.5, b_min=0, b_max=1, clip=True)`. Volumes whose 0.5th and 99.5th percentiles are equal are refused as constant.
- **Sliding window:** `roi_size = (192, 192, 32)` in nibabel/MONAI `(X, Y, Z)` order, `overlap = 0.5`, Gaussian importance (`sigma_scale = 0.125`, clamped at `1e-3`), replicate padding, deterministic `tta = False` baseline.
- **Outputs:** Two independent sigmoid channels thresholded at `>= 0.5` (configurable) on the native input grid (or atlas grid on bypass):
  - `1`: Peritumoral oedema (channel 0 only; `# edema` upstream)
  - `2`: Metastasis (enhancing + necrosis, channel 1; overwrites label 1)
  - Separate binary masks (`whole_mask`, `metastasis_mask`), optional `brain_mask` when preprocessing ran, per-region volumes (mL), 26-connected metastasis lesion counts (`>= 5` voxels), and `qc-report.json`.
- **Analysis scope & research use:** Only tissue inside the extracted brain is analysed. Tumours at the skull base or outside the brain, and very small tumours, can be missed. Check the brain mask. An empty result does not exclude disease. Research use only, not for diagnosis.
- **Calibration & laterality:** Preprocessing QC limits were calibrated on a small set of adult heads and no paediatric scans. For a single T1c input, left–right mirroring cannot be detected from the image alone and relies on the NIfTI header handedness.
