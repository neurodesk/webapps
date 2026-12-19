# fNIRS Explorer

Browser-based quantitative functional Near-Infrared Spectroscopy (fNIRS) analysis for SNIRF (`.snirf`, `.snirf.gz`) recordings.

## Capabilities
- **SNIRF HDF5 parsing (`h5wasm`):** Reads dual-wavelength continuous-wave recordings, 3D/2D optode layouts, cranial fiducials, and stimulus event groups directly in a Web Worker without uploading data.
- **Signal processing & QC:** Optical density conversion, cardiac-band (`0.7–1.5 Hz`) Scalp Coupling Index (SCI) channel QC, TDDR motion artifact repair (Fishburn et al. 2019), wavelength-matched nearest short-channel regression (Scholkmann et al. 2014), Modified Beer–Lambert Law (`HbO`/`HbR`/`HbT` in `µM` using Prahl/OMLC extinction coefficients), zero-phase Butterworth bandpass filtering (`sosfiltfilt`), and event-locked HRF block averaging.
- **Interactive visualization & exports:** HRF curves with trial-level ± SEM ribbons, 2D scalp/probe montage colored by Task `ΔHbO` or SCI, continuous trace browser with stimulus markers, channel QC & HRF metrics CSV, HRF curves CSV, SVG figures, stimulus events CSV, and provenance JSON.

## Development
```bash
pnpm --filter fnirs-explorer dev
pnpm --filter fnirs-explorer test
pnpm --filter fnirs-explorer build
pnpm --filter fnirs-explorer test:e2e
```
