# ARIA Report

Browser-local, open-source research webapp for monitoring and quantifying **Amyloid-Related Imaging Abnormalities (ARIA)** on brain MRI:

- **ARIA-E (edema / sulcal effusion):** Rigid baseline-to-follow-up FLAIR registration (`@neurodesk/greedy`), SynthStrip brain masking, piecewise-linear intensity normalization, longitudinal positive change detection, optional FLAMeS chronic WMH exclusion, site merging, and native-space physical morphometry.
- **ARIA-H microhemorrhages:** SHIVA-CMB v5 3D ResUnet (`160 × 214 × 176` at 1 mm RAS, WebGPU with WASM CPU fallback), 26-CC extraction, `> 10 mm` macrohemorrhage flagging, and longitudinal baseline-to-follow-up centroid matching for incident microhemorrhage counts.
- **ARIA-H superficial siderosis (cSS):** Transparent cortical-shell hypointensity candidate detection with longitudinal cortical vein subtraction; candidates are excluded from grading until explicitly confirmed by a reviewer.
- **Standardized reporting:** Exact FDA US Prescribing Information Table 5 (Leqembi / Kisunla) severity rules, interactive Barkhof ARIA-E Grand Total Score (BGTS, 0–60), optional MNI ICBM152 2009a lobe & hemisphere localization, clickable RAS jumps in NiiVue, and synchronized JSON, Markdown, TSV, and NIfTI exports.

> **Research use only. Not a medical device.** Automated candidates require expert radiologist review and must not be used for clinical diagnosis or treatment decisions. Source code is Apache-2.0; SHIVA-CMB v5 weights are licensed under **CC BY-NC-SA 4.0** (non-commercial research use only).

## Development

```bash
pnpm --filter @neurodesk/aria-report test
pnpm --filter aria-report test
pnpm --filter aria-report lint
pnpm --filter aria-report build
pnpm --filter aria-report test:e2e
```
