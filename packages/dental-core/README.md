# `@neurodesk/dental-core`

Shared browser-local dental imaging primitives for the SciGet Dental Webapps catalogue (`dentalapps.sciget.org`):

- `notation`: ISO 3950 FDI canonical tooth identifiers with Universal and Palmer conversion.
- `calibration`: Tagged-union spatial calibration provenance (`dicom-pixel-spacing`, `dicom-imager-spacing`, `ruler`, `known-object`, `manual-px-per-mm`, `none`).
- `geometry2d`: 2D distance, angles, projections, Catmull-Rom splines, least-squares circle fitting, interval overlaps, and bilateral asymmetry indices.
- `analysis`: Declarative landmark measurement engine with norm deviation scoring.
- `raster`: PNG, JPEG, and uncompressed single-frame 8/16-bit DICOM decoding with MONOCHROME1 normalization and 1D profile sampling.
- `report`: Unified RFC-4180 CSV and JSON provenance export.
- `viewer2d`: Touch-friendly interactive 2D radiograph `<canvas>` viewer with pan/zoom, window/level, draggable landmarks, keyboard nudging, and offset magnification loupe.
- `phantoms`: Seeded deterministic synthetic radiograph generators with analytic ground truth.
