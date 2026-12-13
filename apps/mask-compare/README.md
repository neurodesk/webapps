# Mask Compare

Compare labels, overlap and surface distances. Compare two integer masks in the same physical grid. Label numbers must have matching meanings. Distances use boundary voxel centres in millimetres. An absent label has no surface distance. Research use only.

## Try it

Select **Motor fMRI · two brain masks**, then **Compare masks**. Compare the EPI brain mask with the region retaining at least two usable echoes in the same motor run (Rorden, CC0). Inspect the difference map and overlap measures. Neither mask is a reference standard. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- First labels (nifti)
- Second labels (nifti)

## Development

Run `pnpm --filter mask-compare dev` from the repository root. Use `pnpm --filter mask-compare test` for unit tests and build before running `pnpm --filter mask-compare test:e2e`.
