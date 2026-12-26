# Orthodontic Progress

Track cephalometric measurements across visits. Load at least two exports for the same subject and method. Visits order by filename date, sequence number, or clinical stage (before/after, pre/post), and can be reordered before running. Measures match by ID and unit. Review missing or uncalibrated values before interpreting change. Research use only.

## Try it

Select **Cephalometric growth · four ages**, then **Compare measurements**. Four radiographic distances from the pituitary to the pterygomaxillary fissure for subject M01 in the UNC study (nlme Orthodont). Inspect the change from 26 mm at age eight to 31 mm at age fourteen. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Ceph Tracer or PA Ceph CSVs (csv, tsv)

## Development

Run `pnpm --filter ortho-progress dev` from the repository root. Use `pnpm --filter ortho-progress test` for unit tests and build before running `pnpm --filter ortho-progress test:e2e`.
