# MSK Measures

Measure body composition, asymmetry and cartilage. Use a manually checked tissue segmentation on the image grid. Set unrelated labels to zero. Measure volumes, intensity, peak slice area, surface area and left/right muscle asymmetry. The adipose share uses the selected tissue volumes only. Research use only.

## Try it

Select **Thigh MRI · vastus lateralis**, then **Measure tissues**. TotalSegmentator MRI s0175, CC BY-NC-SA 2.0. A 34-slice slab with MuscleMap predictions for left (7101) and right (7102) vastus lateralis. Compare partial volumes and inspect the asymmetry summary. Predictions require review. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- CT, MRI or quantitative map (NIfTI or a single DICOM series)
- Tissue labels (nifti)

## Development

Run `pnpm --filter msk-measures dev` from the repository root. Use `pnpm --filter msk-measures test` for unit tests and build before running `pnpm --filter msk-measures test:e2e`.
