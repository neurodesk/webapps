# `qiba-msk` (Pure-Rust QIBA MSK CLI)

Cross-platform, zero-DLL Rust executable for knee cartilage segmentation (DOSMA `goyal_sagittal` ONNX via `tract-onnx`), `for-identity` and bounded 6-DOF NCC `rigid` DESS-to-MAPSS registration, and variable-projection mono-exponential T1rho/T2 relaxometry.

Consolidated from the parity-verified `neurodesk/pride` `pride-qiba` crate (`Dice = 1.000000` vs upstream `gattia/DOSMA`) so Philips PRIDE and GE SIGNAWorks execute one shared scientific implementation with zero drift.

## Usage

```bash
qiba-msk self-check [--model goyal_sagittal.onnx]
qiba-msk run \
  --dess dess_rss.nii.gz \
  --mapss-t1rho mapss_t1rho_4d.nii.gz \
  --timings timings.json \
  --model goyal_sagittal.onnx \
  --registration rigid \
  --output-dir out/ \
  --report report.json
```
