---
"histo2mri": minor
"@neurodesk/histo2mri": minor
---

Replace Histology to MRI (`histo2mri`) with the curved-surface `histo2mri` (v0.1.1) and `cleanslide` (v0.2.0) registration pipeline:

- New DOM-free Rust/WebAssembly engine (`@neurodesk/histo2mri`, `exes/histo2mri`) running full section preprocessing, patch matching, robust TPS, curved-sheet refinement, and version 5 transform grid export in Web Workers.
- Section mounting setup, 3D NiiVue histology-on-MRI overlay, zoomed full-resolution MRI-on-histology viewer (`NVSlide`), sheet and full-resolution TIFF exports, ZIP export, and optional remote `neurodesk-compute` container execution.
- Retire the previous Greedy-based implementation and its portable Node CLI builds under `histo2mri` (preserving historical releases), pointing Standalone to the `histo2mri` Neurodesk container and `neurodesk-compute`.
- Discover subjects and microscopy sections in a BIDS folder and register the selected raw or cleaned section.
