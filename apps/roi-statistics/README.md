# ROI Statistics

Measure regional intensities, volumes and histograms. Measure intensities inside matching integer labels. Background label zero is excluded. Histograms use the range of each region and statistics use the population standard deviation. Research use only.

## Try it

Select **Brain PET · seven regions**, then **Measure regions**. OpenNeuro ds001421, subject 01. Static [11C]SB207145 PET with FreeSurfer regions, CC0. Compare regional activity in Bq/mL, voxel counts and histograms. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Intensity image (NIfTI or a single DICOM series)
- Atlas labels (nifti)

## Development

Run `pnpm --filter roi-statistics dev` from the repository root. Use `pnpm --filter roi-statistics test` for unit tests and build before running `pnpm --filter roi-statistics test:e2e`.
