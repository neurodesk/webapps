# Cohort Explorer

Compare measurements, outliers and visits across subjects. Use one row per subject and visit with a numeric measurement. Leave the visit column blank for a cross-sectional cohort. Visit order is natural numeric or ISO date order. Outlier flags are descriptive. Research use only.

## Try it

Select **Orthodontic growth · 27 subjects**, then **Compare visits**. Longitudinal craniofacial distances in millimetres at ages 8, 10, 12 and 14 from the UNC study (nlme Orthodont). Compare 27 subjects at each age and changes since age eight. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- CSV or TSV measurements (csv, tsv)

## Development

Run `pnpm --filter cohort-explorer dev` from the repository root. Use `pnpm --filter cohort-explorer test` for unit tests and build before running `pnpm --filter cohort-explorer test:e2e`.
