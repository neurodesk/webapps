# T2 Mapping

Fit T2 and signal maps from multi-echo spin echoes. Unweighted least squares of log signal against echo time. Input is a 4D stack of registered spin echoes with increasing echo times. Non-decays and signals at or below the floor are excluded. No offset or stimulated echo correction. Research use only.

## Try it

Select **Renal MRI · ten spin echoes**, then **Fit T2**. Siemens renal MRI from A. J. Daniel, Zenodo 8160856, CC BY 4.0. Ten echoes from 12.9 to 129 ms. Review T2, fit quality and the mask of decays above the signal floor with log fit R² of at least 0.90. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- 4D multi-echo spin echo (NIfTI or a single DICOM series)

## Development

Run `pnpm --filter t2-mapping dev` from the repository root. Use `pnpm --filter t2-mapping test` for unit tests and build before running `pnpm --filter t2-mapping test:e2e`.
