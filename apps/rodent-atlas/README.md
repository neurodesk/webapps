# Rodent Atlas

Align atlas labels to rodent MRI and measure regions. Supply a matching species and contrast template and its integer labels. ANTs SyN maps the atlas to subject MRI using nearest interpolation for labels. Check the aligned anatomy and label boundaries before interpreting volumes. Research use only.

## Try it

Select **CAMRI mouse MRI · Allen atlas**, then **Register atlas**. The example pairs a Brainchomp-extracted T2w MRI of CAMRI mouse 012 with 12 Allen CCFv3 divisions on a 0.2 mm grid. The original 0.16 mm scan was resampled at 0.1 mm for extraction and 0.2 mm for registration. Check the registered template and transferred labels before interpreting volumes. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Mouse or rat MRI (NIfTI or a single DICOM series)
- Matching atlas MRI (NIfTI or a single DICOM series)
- Atlas labels (nifti)

## Development

Run `pnpm --filter rodent-atlas dev` from the repository root. Use `pnpm --filter rodent-atlas test` for unit tests and build before running `pnpm --filter rodent-atlas test:e2e`.
