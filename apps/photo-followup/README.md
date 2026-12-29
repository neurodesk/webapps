# Photo Follow-up

Compare calibrated wound and lesion areas across visits. Load PNG or JPEG photos and a CSV with file, visit, lesion, x, y, radius and px_per_mm. Coordinates and radius are in pixels. Visits follow numeric, date, or CSV row order, with the first visit as baseline. Leave px_per_mm blank for pixel counts without physical changes. Review each threshold overlay. Research use only.

## Try it

Select **Dermoscopy · paired captures**, then **Compare areas**. Two captures of ISIC lesion IL_7114869, CC0. Capture times and physical scale are unknown. Review threshold masks and pixel counts. Physical areas and changes stay blank. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Visit photos or binary masks (png, jpeg)
- Lesion locations and scale (csv, tsv)

## Development

Run `pnpm --filter photo-followup dev` from the repository root. Use `pnpm --filter photo-followup test` for unit tests and build before running `pnpm --filter photo-followup test:e2e`.
