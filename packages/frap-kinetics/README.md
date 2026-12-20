# @neurodesk/frap-kinetics

Pure-JavaScript Fluorescence Recovery After Photobleaching (FRAP) kinetic modeling: Phair double / full-scale / single normalization, single-exponential, double-exponential, and Soumpasis 2D uniform-disk diffusion fitting with AICc selection and 2D+T TIFF movie ROI extraction.

## CLI Usage

```bash
frap-kinetics frap_curve.csv -o results/ --normalization double --bleach-radius-um 2.5
frap-kinetics frap_movie.ome.tif -o results/ --roi-mode circle --bleach-x 64 --bleach-y 64 --bleach-radius-px 8 --report report.json
frap-kinetics self-check
```

## Outputs

- `metrics.csv` — Model comparison table (`single_exp`, `double_exp`, `soumpasis`) with half-time, mobile fraction, apparent diffusion coefficient D, R², RMSE, and AICc.
- `curves.csv` — Per-frame raw, normalized, fitted, and residual fluorescence traces.
- `roi_mask.tif` — Lossless ROI bitmask TIFF (movie inputs only: bit 0=bleach, bit 1=reference, bit 2=background).
- `provenance.json` — Run parameters, inputs, and structured summary.

## TIFF Format Support

The zero-dependency Node CLI supports Classic TIFF and BigTIFF greyscale stacks (little/big endian, strips/tiles) with Uncompressed, LZW, Deflate/zlib, and PackBits compression (Predictors 1, 2, and 3). JPEG and ZSTD TIFF compressions are not supported in the standalone CLI; re-save with Deflate, LZW, or uncompressed TIFF if needed.
