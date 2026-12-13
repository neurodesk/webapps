# PET SUVR

Normalise PET uptake to a labelled reference region. Divide static PET uptake by the mean of a user-selected reference region. Supply a matched integer atlas. The appropriate reference region and acquisition window depend on your tracer and study. Research use only.

## Try it

Select **Brain PET · cerebellum reference**, then **Calculate SUVR**. OpenNeuro ds001421, subject 01. [11C]SB207145 uptake from 60–120 minutes with cerebellum (6) as the example reference, CC0. Reference mean SUVR is one. Review tracer-specific reference selection before research use. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Static PET uptake (NIfTI or a single DICOM series)
- Aligned atlas (nifti)

## Development

Run `pnpm --filter pet-suvr dev` from the repository root. Use `pnpm --filter pet-suvr test` for unit tests and build before running `pnpm --filter pet-suvr test:e2e`.
