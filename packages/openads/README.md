# `@neurodesk/openads`

Runtime-independent acute ischemic stroke DWI/PWI processing, JHU-ICBM atlas quantification, Lundberg TreeSHAP evaluation, and StrokeView UMAP cohort analysis for Neurodesk Webapps.

Developed in collaboration with Andreia V. Faria and the Faria Lab (Johns Hopkins University, [StrokeFAIR](https://strokefair.org)).

## Modules

- `@neurodesk/openads/volume` — NIfTI-1 3D/4D I/O, RAS canonical reorientation, unified DWI/b0 frame and b-value planning (`planDwiAdcSelection`, `applyDwiAdcPlan`), ADC calculation, masking, padding, percentile-clip/z-score normalization, and binary morphology.
- `@neurodesk/openads/dagmnet` — 16-pass strided sliding-window inference drivers for DAGMNet DWI (ch3) and DAGMNet PWI (ch4).
- `@neurodesk/openads/ttp` — 4D PWI slice-time correction, 4D separable Gaussian filtering, baseline/Gd concentration mapping, peak detection, neighbor NaN fill, and TTP denoising.
- `@neurodesk/openads/atlases` — JHU-ICBM MNI152 1 mm (`182×218×182`) arterial, lobar, MCA-ASPECTS, pcASPECTS, BPM Type-I and ventricle LVOR/LVIR overlap, QFV vectors, core–penumbra mismatch, CSV exports, and Automatic Radiological Report formatting.
- `@neurodesk/openads/treeshap` — Exact Lundberg TreeSHAP binary forest decoder and evaluator (`models/aa-shap/*.bin`).
- `@neurodesk/openads/cohort` — StrokeView 1,861-patient UMAP projection via inverse-distance-weighted k-NN in scaled QFV space and nearest-neighbor clinical phenotype summaries.
- `@neurodesk/openads/assets` — Commit-pinned Hugging Face URLs and SHA-256 checksums (`model.manifest.json`).

## Diffusion b-values and ADC calculation (CLI & library)

Both the CLI (`openads`) and the browser worker call `planDwiAdcSelection` + `applyDwiAdcPlan` so frame choice and `ADC = ln(S_low / S_high) / (b_high - b_low)` are identical across runtimes.

- **Where b-values come from:** Same-directory, exact-stem, case-sensitive `.bval` or BIDS `.json` sidecars (`DiffusionBValue` / `DiffusionBValues`), explicit sidecar flags (`--bval`, `--dwi-json`, `--b0-json`), or explicit numeric flags (`--b-value`, `--b0-value`).
- **Which source wins:**
  - **Supplied `--adc`:** Skips ADC computation without changing how DWI frames are chosen: for 3D DWI no b-value is needed and no sidecars are read; for 4D DWI the same frame-selection rules apply.
  - **3D DWI + `--b0`:** `--b-value` and `--b0-value` override missing or invalid sidecars. When `--b0` has no low-b sidecar and `--b0-value` is omitted, `0` is used and recorded as `assumed 0` in `qc-report.json`, `--report`, and the radiological text report.
  - **4D DWI:** Per-volume `.bval` and `.json` values are treated identically and always govern frame selection (with or without `--adc`); `--b-value` / `--b0-value` select matching shells (refusing with the available shells if unmatched). A scalar JSON b-value next to a 4D DWI is not per-volume information and is treated as none given. Without per-volume values (with or without `--adc`), `--b-value` is required (otherwise the CLI refuses and asks for a matching `.bval`, `--b-value`, or a single 3D DWI): with no separate `--b0` volume 1 is treated as low-b and volumes 2–N are averaged as DWI; with a separate `--b0` all 4D volumes are averaged as DWI (both stated in the report and JSON).
- **When the CLI refuses:** Missing b-value without `--adc`; conflicting `.bval` and `.json`; multiple b-values for a 3D image; empty/malformed JSON; negative, non-numeric, or `b_high <= b_low`; 4D with no diffusion-weighted shell; or an explicit 4D value not matching any shell.

## Attribution & License

© The Johns Hopkins University. Derived from [OpenADS (ADSWeb)](https://github.com/farialab/OpenADS) and [StrokeView / StrokeFAIR](https://strokefair.org) developed by **Andreia V. Faria, Chin-Fu Liu, and the Faria Lab** (Johns Hopkins University School of Medicine).

Licensed under the **JHU Non-Profit Research Software License Agreement** — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for full terms and required citations. Non-commercial academic and non-profit research use only.

Healthy brains can show false stroke detections, and small, brainstem or skull-base lesions can be missed. Check the masks against the original images. An empty mask does not exclude acute stroke. Research use only, not for diagnosis.
