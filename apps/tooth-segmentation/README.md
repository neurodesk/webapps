# Tooth Segmentation

Separate tooth candidates and propose FDI numbers. For a level, single permanent arch in RAS coordinates. Threshold and distance watershed separate bright candidates. Review proposed FDI numbers carefully. Missing teeth, mixed dentition, bridges, bone and metal can cause incorrect labels. Research use only.

## Try it

Select **Dental CBCT · partial arch**, then **Separate teeth**. STS-3D-Tooth ROI_L_004 (CC BY 4.0), partial arch crop at 0.5 mm with restorations. Inspect thresholded candidates for splits, metal and bone. Numbering is turned off for this crop. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Single-arch CBCT crop (NIfTI or a single DICOM series)

## Development

Run `pnpm --filter tooth-segmentation dev` from the repository root. Use `pnpm --filter tooth-segmentation test` for unit tests and build before running `pnpm --filter tooth-segmentation test:e2e`.
