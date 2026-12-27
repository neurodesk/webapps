# openads

## 0.3.20261227

### Minor Changes

- Add the OpenADS + StrokeView acute stroke MRI webapp (`apps/openads`) and reusable `@neurodesk/openads` core package, integrating Faria Lab's ADSWeb and StrokeView workflows directly into the Neurodesk imaging workspace:

  - **Full client-side DWI/PWI pipeline:** Supports pre-registered MNI152 lesion reporting, native DWI + b0/ADC segmentation (SynthStrip skull stripping, ANTs MNI152 affine/optional SyN registration, 16-pass DAGMNet DWI core segmentation, native-space restoration), and 4D PWI time-to-peak (TTP) + DAGMNet PWI hypoperfusion and core–penumbra mismatch quantification.
  - **Radiological reporting, TreeSHAP & StrokeView cohort:** Runs all 29 OpenADS Random Forest ONNX classifiers (arterial territories, anatomical lobes, MCA ASPECTS, hydrocephalus), exact Lundberg TreeSHAP feature attributions, and interactive 1,861-patient StrokeFAIR UMAP projection with k-NN clinical phenotype summaries and CSV/report exports.
  - **Pinned assets & shared engines:** Pins all OpenADS/StrokeView models, atlases, SHAP forests, cohort datasets, and StrokeFAIR examples to Hugging Face (`neurodeskorg/webapps@63149f27d8461edff52e92ea18d52f69671433bb`) and deduplicates `syncro-registration.wasm` via `runtime-assets/manifest.json`.

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement).

### Patch Changes

- Switch back from the `Report` tab to the MRI viewer on new scan loads and hide the overlay opacity slider while viewing `Report`.
- 97c9563: Fix three issues in OpenADS (`apps/openads` and `@neurodesk/openads` CLI):

  - Use the actual diffusion b-value (from exact-stem `.bval` or BIDS `.json` sidecars — including those written by `dcm2niix` — or explicit `--b-value`/`--b0-value` flags and browser fields) and compute `ADC = ln(S_low / S_high) / (b_high - b_low)` instead of silently assuming `b = 1000`. Refuse missing, conflicting, or ambiguous b-values, record b-value provenance (including `assumed 0` when low-b is omitted for a separate `b0` scan), and accept pre-computed ADC maps without a b-value for 3D DWI (4D DWI without per-volume b-values still requires `--b-value` or a matching `.bval`/`.json` sidecar so frames are selected explicitly).
  - Fix the CLI radiological text report (`*_radiological_report.txt`), which previously wrote `[object Object]` instead of the formatted report text.
  - Display a shared false-detection and research-use notice in the web app results, text/JSON reports, and CLI output for both empty and non-empty masks.

- Updated dependencies [97c9563]
- Updated dependencies
  - @neurodesk/openads@0.3.20261227

## 0.2.20261223

### Minor Changes

- Avoid double-gzipping native-space stroke and brain mask NIfTI outputs already returned as `.nii.gz` by `ants.applyTransforms`.

## 0.1.20261223

### Patch Changes

- Fix Node CLI SynthStrip session disposal and native-space brain mask inverse resampling, and record nested `manifest.json` files in portable archives.

## 0.1.20261217

### Patch Changes

- Load report models in small parallel batches while preserving the order of scoring and results.
