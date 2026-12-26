# Cell Tracker

Track labelled cells, divisions and spatial neighbours. Use one multi-page integer label TIFF stack or 2+ single-frame 2D label TIFFs. Multi-file frames sort numerically by name and adjust speeds across missing frame numbers. Links use nearest centroids and a maximum step. Splits are candidate divisions for review, not verified lineage. Research use only.

## Try it

Select **Cell migration · six frames**, then **Track cells**. Six consecutive cancer cell label frames from Tinevez, Jacquemet and Pylvänäinen, Zenodo 5221424, CC BY 4.0. Review tracks and neighbours in pixels per frame. Physical calibration is unavailable. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- TIFF label stack or 2+ label frames (tiff)

## Development

Run `pnpm --filter cell-tracker dev` from the repository root. Use `pnpm --filter cell-tracker test` for unit tests and build before running `pnpm --filter cell-tracker test:e2e`.
