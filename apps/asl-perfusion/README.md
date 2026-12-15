# ASL Perfusion

Map blood flow from single-delay pCASL pairs and M0. Single-delay pCASL using matched, motion-corrected mean control, label and calibrated M0 images on the same intensity scale. Confirm all sequence settings. The model assumes full delivery of the tagged bolus. Negative values are retained. Research use only.

## Try it

Select **Resting pCASL · 50 pairs**, then **Map perfusion**. Galiano et al., OpenNeuro ds000240, CC0. Mean control, label and M0 from subject 01. Delay 1500 ms, duration 1600 ms, efficiency 0.72. Review the perfusion map and valid mask. The M0 threshold excludes low signal. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Mean control image (NIfTI or a single DICOM series)
- Mean label image (NIfTI or a single DICOM series)
- Calibrated M0 image (NIfTI or a single DICOM series)

## Development

Run `pnpm --filter asl-perfusion dev` from the repository root. Use `pnpm --filter asl-perfusion test` for unit tests and build before running `pnpm --filter asl-perfusion test:e2e`.
