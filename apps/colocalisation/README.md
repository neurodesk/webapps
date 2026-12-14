# Colocalisation

Measure fluorescence overlap between two channels. Load two registered, single-channel TIFF images or stacks. Pearson uses all paired intensities. Thresholded Manders fractions measure the share of each channel signal above its own threshold that also exceeds the other threshold. Research use only.

## Try it

Select **Allen cells · membrane and nuclei**, then **Measure overlap**. Matched fluorescence channels from a microscopy section (Allen Institute for Cell Science, CC0). Inspect Pearson correlation, thresholded Manders fractions and the overlap mask. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- First channel (tiff)
- Second channel (tiff)

## Development

Run `pnpm --filter colocalisation dev` from the repository root. Use `pnpm --filter colocalisation test` for unit tests and build before running `pnpm --filter colocalisation test:e2e`.
