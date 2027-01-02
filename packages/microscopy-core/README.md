# `@neurodesk/microscopy-core`

Shared building blocks for the Neurodesk microscopy webapps and portable Node CLIs.

## Subpath exports

- `@neurodesk/microscopy-core/tiff-node` — Zero-dependency Node.js Classic/BigTIFF multi-page greyscale reader/writer (LZW, Deflate, PackBits, Predictors 1/2/3, OME-XML & ImageJ metadata) and symlink-safe report path guards.
- `@neurodesk/microscopy-core/image-io` — DOM-free 2D/3D microscopy TIFF, OME-TIFF, ImageJ TIFF, and PNG decoding, brightfield RGB loading, ImageJ/OME physical spacing extraction, and 16/32-bit label-TIFF writing.
- `@neurodesk/microscopy-core/niivue` — DOM-free microscopy-to-NIfTI display-volume wrapping (2D/3D scalar, 2D+T movies, RGBA32 colour/composite overlays, Y-flipped top-origin geometry, spacing in µm/mm, percentile display windows, and label/ROI/zone/channel colormaps for `@neurodesk/webapp-components/viewer/labelColormap.js`).
- `@neurodesk/microscopy-core/segmentation` — Shared instance-segmentation helpers: bounded parameter validation, filesystem-safe output naming, 2D morphometry & boundary outlines, permutation-invariant instance evaluation (`compareInstanceLabels`), CSV/table formatting, and provenance builders.
- `@neurodesk/microscopy-core/workspace` — Browser-only `mountMicroscopyWorkspace()`, NiiVue microscopy viewer controller (`createNiivueController`), module-worker runner (`runWorker`), parameter form sync, atomic Undo controller, and example/result/status wiring.
