# Transform Studio

Apply saved transforms to images, masks and landmarks. Enter a moving-to-fixed 4×4 RAS millimetre matrix as text, or the ANTs affine and optional forward warp from one registration. Use nearest for labels. For warped landmarks, include the inverse warp. ANTs points use a linearly sampled inverse coordinate field on the moving grid. Research use only.

## Try it

Select **Brain perfusion · align M0 scans**, then **Apply transform**. OpenNeuro ds000240, subject 01, CC0. First and tenth calibration frames with a translation estimated from their intensity centroids. Resample the tenth frame and inspect the transformed centroid in RAS millimetres. Download the results and settings from Output. See [dataset sources and preparation](../../docs/quality/analysis-examples.md).

## Inputs

- Image or labels (NIfTI or a single DICOM series)
- Reference grid (NIfTI or a single DICOM series)
- RAS 4×4 text or ANTs affine (txt, mat)
- ANTs forward warp (optional) (nifti)
- Moving RAS points (x,y,z CSV, optional) (csv, tsv)
- ANTs inverse warp for landmarks (optional, NIfTI)

## Development

Run `pnpm --filter transform-studio dev` from the repository root. Use `pnpm --filter transform-studio test` for unit tests and build before running `pnpm --filter transform-studio test:e2e`.
