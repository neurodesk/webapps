# fNIRS Explorer (`apps/fnirs-explorer`, `packages/fnirs-explorer`)

## Invariants

- **SNIRF HDF5 Parsing & Privacy (`packages/fnirs-explorer/src/snirf.js`):**
  - Uses `h5wasm@0.11.1` (NIST wrapper + The HDF Group `libhdf5` WASM) via its default ESM in-memory filesystem identically in Node offline tests and Browser Web Workers (no `/tmp` files). `h5wasm` must remain under `dependencies` (never `devDependencies`) so `scripts/lib/license-staging.mjs` automatically stages `LICENSE.txt`.
  - Privacy: strictly reads only `LengthUnit` and `TimeUnit` from `metaDataTags` (and never echoes unrecognized unit tag text in warnings); `SubjectID`, `DateOfBirth`, `sex`, `MeasurementDate`, `MeasurementTime`, arbitrary tags, and input filenames are never written into UI summaries, CSV tables, WebMCP outputs, or provenance JSON. Free-text CSV cells neutralize leading formula characters (`=`, `+`, `-`, `@`, `\t`, `\r`) while leaving numeric columns untouched.
  - Multi-wavelength SNIRF files (> 2 wavelengths per pair) select the widest wavelength pair bracketing the ~800 nm Hb/HbO2 isosbestic point and emit a warning.
  - Flat/constant signals are marked `qcStatus: "bad"` (`flat_signal`), and non-flat channels when SCI cannot be computed are marked `qcStatus: "unchecked"` (`sci_unavailable`) — never `"good"` — so they are excluded from cortical grand-average HRF and preferred good-SCI short-channel pools.
  - Logical HDF5 dataset dimensions (`nSamples * nMeas <= 32,000,000`) are checked before materializing arrays; gzip inflation is size-capped (`128 MiB`). Integer scalars (`BigInt` / typed arrays) are range-checked and coerced before comparing `dataType === 1`. Non-positive `wavelengthActual` values are ignored in favor of `probe/wavelengths`; missing/`"unknown"` `TimeUnit` defaults to seconds with a warning.
  - Sampling rate uses exact MNE uniform convention `(N - 1) / (t[N - 1] - t[0])` after rejecting gaps exceeding 5% relative step deviation. Identical Homer3 duplicate stimulus groups (`stim01` == `stim1`) are deduplicated.
  - Geometry safety: if declared units under `lengthUnit: "auto"` produce implausible median separations (`< 5 mm` or `> 100 mm`), non-positive separations, or 2D-only flattened layouts, OD/SCI/TDDR still complete while quantitative `µM` MBLL conversion is withheld (`mbllAvailable: false`) until geometry units are explicitly confirmed.
- **Quantitative Numerics (`optical.js`, `qc.js`, `tddr.js`, `scr.js`, `mbll.js`, `hrf.js`, `montage.js`):**
  - Reuses `designButterworthSos`, `computeSosFiltZi`, `defaultSosPadlen`, `sosFilt`, and `sosFiltFilt` from `@neurodesk/eeg-explorer/filter` with zero local Butterworth duplication.
  - TDDR uses exact `padlen = 0` forward-backward 3rd-order `0.5 Hz` Butterworth filtering (forward initialized with `zi * x[0]`, backward initialized with `zi * y_fwd[n - 1]`) and Tukey biweight IRLS with explicit `|mu - mu0| < D * max(|mu|, |mu0|)` stopping criterion, matching MNE `_TDDR` to `<= 1e-11 OD`.
  - Short-channel regression matches candidates strictly by nominal wavelength index (Scholkmann et al. 2014 Eq. 26–27, matching `mne-nirs` PR #745 `65bd6e8` when `requireGoodShortChannels: false`, and preferring good-SCI short channels by default; never reproducing the `mne-nirs <= 0.7.3` cross-wavelength bug).
  - Modified Beer–Lambert Law embeds the 201-row `600–1000 nm` Prahl/OMLC extinction table (`× 0.2303`, `* 1e3` → `µM`, matching MNE `beer_lambert_law` to `<= 1e-12 µM`) with relative condition-number guarding (`cond(EL) <= 1e6`).
  - HRF block averaging uses round-half-to-even sample indexing (`roundHalfToEven`), inclusive baseline bounds `[baselineStartSec, 0]`, and trial-level spatial grand-average SEM over **good long** channels only (never falling back to bad channels when `goodLongPairs === 0`).
  - 2D montage projection builds an orthonormal RAS head frame from `LPA`/`RPA`/`NASION` when present, falling back honestly to a labelled `probe-layout` without head outline when fiducials are absent or degenerate.
- **UI & Contracts:**
  - `recordingInput` uses `kind: "dataset"`, dispatches `nd-files` for `pageDrop` Undo, and remains enabled during preview inspection.
  - Version string in `apps/fnirs-explorer/src/config.js` is imported from `../package.json`.
