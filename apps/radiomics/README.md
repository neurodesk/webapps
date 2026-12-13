# Radiomics

Extract intensity, shape and 3D texture features. Calculate first-order statistics, exposed voxel-face area and symmetric co-occurrence features. Each label uses its own intensity range and six face neighbours. The unresampled grid and bin count affect results. Research use only.

## Try it

Select **Brain PET · regional texture**, then **Extract features**. OpenNeuro ds001421, subject 01. Static [11C]SB207145 PET with FreeSurfer regions, CC0. Inspect seven rows of shape, intensity and texture features. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Intensity image (NIfTI or a single DICOM series)
- Region labels (nifti)

## Development

Run `pnpm --filter radiomics dev` from the repository root. Use `pnpm --filter radiomics test` for unit tests and build before running `pnpm --filter radiomics test:e2e`.
