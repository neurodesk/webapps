# Fetal Segmentation (SVRTK BOUNTI)

Browser-native 3D fetal brain extraction and 19-label anatomical tissue parcellation for reconstructed T2w fetal brain MRI, ported from [SVRTK/auto-proc-svrtk](https://github.com/SVRTK/auto-proc-svrtk) (King's College London).

## Features

- Loads 3D reconstructed T2w fetal brain MRI in NIfTI (`.nii`/`.nii.gz`) or DICOM (converted locally with `dcm2niix`), pairing directly with **NeSVoR** in the `fetal-imaging` catalogue.
- Runs WebGPU- and WASM-native SVRTK BOUNTI 3D AttentionUNet ONNX models (`svrtk-bet-attunet-1lab.onnx`, `svrtk-bounti-attunet-19lab.onnx`, and `svrtk-early-bounti-attunet-19lab.onnx`) locally in the browser with optional left–right flip test-time augmentation.
- Visualizes multi-label anatomical overlays with the official dHCP/BOUNTI ITK-SNAP colour scheme in NiiVue with interactive mask editing, per-structure & composite volumetry tables (`mm³` / `mL`), optional 20–40 week gestational-age normative centiles (accepting 16–40w GA), and downloadable NIfTI, CSV, and JSON reports.

## Development & Tests

```bash
pnpm --filter fetalsegmentation dev
pnpm --filter fetalsegmentation build
pnpm --filter fetalsegmentation test
pnpm --filter fetalsegmentation test:e2e
pnpm --filter @neurodesk/fetalsegmentation test
pnpm --filter @neurodesk/fetalsegmentation test:reference
```
