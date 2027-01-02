# HistoQC

Browser-native digital pathology quality control and artifact detection ported from [choosehappy/HistoQC](https://github.com/choosehappy/HistoQC) (Janowczyk et al., 2019).

## Capabilities

- **Slide formats**: TIFF, OME-TIFF, pyramidal Aperio SVS (range-read IFD pyramid inspection via `geotiff`), PNG, JPEG, and WebP.
- **Modular QC pipeline** (Web Worker, zero ML weights, deterministic):
  - Tissue foreground detection (`LightDarkModule`: intensity + RGB dispersion threshold or global Otsu).
  - Artifact masking: dark artifacts, multi-color felt-tip pen markings (green, blue, red, vivid pink), high-OD tissue folds, optional coverslip/air-bubble flat regions (`BubbleRegionByRegion.detectSmoothness`), optional adipose/fat-like removal, and out-of-focus blur (`BlurDetectionModule`: Gaussian-smoothed 3×3 Laplacian magnitude).
  - Morphological cleanup (`fillSmallHoles`, `removeSmallObjects`, `finalProcessingSpur`, `finalProcessingArea`).
  - Quantitative metrics: Tenengrad, Michelson, and RMS contrast, Laplacian variance, grayscale/RGB/YUV brightness, 20-bin RGB density histogram, and Ruifrok & Johnston Beer-Lambert stain deconvolution (`hed_from_rgb`, `hdx_from_rgb`, `hpx_from_rgb`).
- **Interactive inspection & exports**: toggleable QC mask overlays, usable-tissue mask view, pseudo-colored H&E stain view, structured QC report tables + RGB histogram SVG, downloadable PNG masks/overlays, HistoQC-compatible `results.tsv`, and JSON provenance report.

## Development & Tests

```bash
pnpm --filter histoqc dev
pnpm --filter histoqc test
pnpm --filter histoqc build
pnpm --filter histoqc test:e2e
```
