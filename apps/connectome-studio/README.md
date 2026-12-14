# Connectome Studio

Explore regional fMRI correlations and seed maps. Load one preprocessed NIfTI run and a label map in its exact grid. Use confound-cleaned time series. Correlations are descriptive, with no nuisance regression or significance testing. Constant signals have undefined correlation. Research use only.

## Try it

Select **Motor fMRI · 100 volumes**, then **Compute correlations**. Rorden motor task, CC0. Motion-corrected multi-echo BOLD after tedana, with regions derived from the strongest absolute ICA loading. Inspect the 13-region correlation matrix and seed map. These task-derived regions are exploratory. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Preprocessed 4D BOLD (NIfTI or a single DICOM series)
- Aligned atlas (nifti)

## Development

Run `pnpm --filter connectome-studio dev` from the repository root. Use `pnpm --filter connectome-studio test` for unit tests and build before running `pnpm --filter connectome-studio test:e2e`.
