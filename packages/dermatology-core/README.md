# `@neurodesk/dermatology-core`

Shared building blocks for the Neurodesk dermatology applications and command-line tools (`dermoscope`, `skin-chromophore`, `wound-planimetry`, `derm-compare`, `dermvit`).

## Subpaths

- `@neurodesk/dermatology-core/raster` — Pure Node PNG/JPEG raster decoder with header preflight, PNG CRC/tRNS/Adam7/16-bit/gAMA/cHRM/iCCP validation, and JPEG EXIF orientation + APP2 ICC profile validation.
- `@neurodesk/dermatology-core/colorimetry` — DOM-free IEC 61966-2-1 sRGB transfer functions, CIE XYZ/L\*a\*b\* (D65) conversions, luminance, exact CIEDE2000 (Sharma et al. 2005), Otsu histogram thresholding, and 2D 3×3 binary morphology + hole filling.
- `@neurodesk/dermatology-core/outputs` — DOM-free output filename stems, RFC 4180 CSV formatting, numeric display formatters, provenance serialization, XML escaping, and tightly-backed PNG encoders via `fast-png`.
- `@neurodesk/dermatology-core/display` — Piecewise color-ramp sampling/LUT helpers, 4-connected mask boundary checks, grayscale mask helpers, and shared `.nd-data-table` / `.nd-report-stack` DOM builders.
- `@neurodesk/dermatology-core/workspace` — Browser 2D photo canvas workspace (`mountDermWorkspace`), pan/zoom controls, color-managed sRGB raster decoding, operation locking, example/file lifecycle, and Web Worker RPC helpers.
