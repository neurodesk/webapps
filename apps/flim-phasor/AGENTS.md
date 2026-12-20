# FLIM Phasor (`apps/flim-phasor`)

- Pure-JS numerical engine lives in `packages/flim-phasor` (`@neurodesk/flim-phasor`), verified by a 4-gate pinned container oracle (`packages/flim-phasor/validation/verify_reference.py`) against PhasorPy 0.6, lfdfiles 2025.3.16, and NumPy 2.2.4.
- Pipeline order is pinned: decode/DFT → IRF calibration (TCSPC only) → exact NaN-aware nearest-edge median smoothing → intensity thresholding → apparent ($\tau_\phi, \tau_m$), normal ($\tau_N$), $\Delta\tau$ & physical QC → optional FRET trajectory & nearest-neighbor $E$ → circular phasor-ROI cursor back-projection.
- Multi-page TCSPC TIFFs may store decay bins along Z or T (single channel only; reject multi-channel `sizeC > 1` or 4D `sizeZ > 1 && sizeT > 1` hyperstacks explicitly). Pre-referenced SimFCS `.ref` / `.r64` files skip IRF calibration with a warning if a reference file is attached.
- Keep `primaryInput` and `referenceInput` as `kind: "dataset"`, emit `nd-files` consistently on both inputs, keep Undo atomic (restoring primary, reference, and parameters together), and refresh downloadable `cursor_mask`, `metrics`, and `provenance` whenever cursors move.
