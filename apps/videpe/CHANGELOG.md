# videpe

## 1.1.20261230

### Minor Changes

- d8ced77: Add VIDEPE (v1.0.1, upstream-synced under AGPL-3.0-only) for browser-based EEG/iEEG visualization, interactive scalp topography, precomputed FieldTrip eLORETA electrical source imaging, and multimodal MRI/PET/SPECT/electrode NiiVue inspection with pinned Hugging Face demos and WebMCP support.

### Patch Changes

- d40297a: Fix real-world EEG and sEMG edge cases:

  - **EEG Explorer**: Trim constant trailing EDF/BDF record padding shared across all EEG channels, require sustained flatline runs to cover at least 5% of the recording before failing QC (logging the triggering interval), skip degenerate-calibration separator channels (such as CHB-MIT `"-"`) as non-EEG with a warning, accept UTF-8 `"µV"`/`"μV"` header units decoded as Latin-1 (and name unrecognized units on load errors), fix automatic focus-channel selection when bad channels are present, validate spatial reference availability before filtering, and switch bipolar or single-channel recordings to "As recorded" on load.
  - **EMG Explorer**: Auto-detect voltage units (`[V]`, `(mV)`, `(µV)`) when all signal channel headers declare the same unit (keeping the fallback unit and warning when only some channels declare a unit, when units are mixed, or when an explicit unit conflicts), exclude duplicate multi-sensor time columns (bracketed time units with `.N`/`_N` suffixes, and steadily increasing `time`/`timestamp`/`time_s`/`time_ms` suffixed columns without dropping muscle channels like `T_1`/`T.1`), accept uniformly rounded timestamps when resolution/duration <= 0.5% while asking for an explicit sample rate on coarser grids and letting explicit rates override irregular time columns with a warning, fall back to Windows-1252 when decoding non-UTF-8 CSV/TXT files while naming bad rows and encoding, and preserve recording time origins (`timeOriginSec`) across exported bursts, fatigue, envelope tables, and plots.
  - **VIDEPE**: Accept BrainVision `.vhdr`/`.eeg` pairs with differing base names when the header's `[Common Infos] DataFile` entry matches the supplied `.eeg` file (case-insensitively, expanding BrainVision's `$b` placeholder).

- fc506bf: Fix 2 critical and 6 high-severity bugs across 8 Neuro webapps identified by the catalog-wide QA audit:

  - **phantomkit**: Migrate viewer layout tabs (`3-Plane`, `Axial`, `Coronal`, `Sagittal`, `3D`), `Report` round-trips, overlay opacity slider, location change listener, and session clearing from removed NiiVue 0.x methods (`setSliceType`, `setMultiplanarLayout`, `setOpacity`) to the NiiVue 1.0 API.
  - **videpe**: Virtualize and memoize unstacked EEG channel plots (reducing mounted canvases from 259 to ~25), batch NiiVue multi-volume `updateGLVolume()` uploads and skip redundant colormap rescans, parallelize example loading, move FieldTrip `.mat` inverse-solution parsing into a Web Worker with `AbortSignal` cancellation, and replace the O(N²) `insideMask` spread-reduce with linear `.push()` (cutting 257-channel scalp EEG load from 96–109 s to ~6.7 s on SwiftShader and ESI toggle from >30 s timeout to ~85 ms).
  - **vesselboost**: Make Step 3 (`#runSegmentation`) immediately runnable on load once WASM preprocessing is ready (explicitly skipping untouched optional steps when running Step 3 directly), await worker `'load'` completion before announcing ready, decompress `.nii.gz` once instead of 3×, probe hardware WebGPU adapters in the inference worker with WASM fallback, remove stray closing tags in `index.html`, and replace deprecated NiiVue `textHeight`.
  - **synthseg**: Await NiiVue `show()` before firing ready status so the viewer is never blank at `t=0`, replace synchronous `Boolean(navigator.gpu)` with an async `navigator.gpu.requestAdapter()` probe, and log startup/load WebGPU-unavailable capability notices at `'warn'` level so the Technical log starts collapsed.
  - **niimath**: Track and download the actual processed artifact (`.mz3` meshes, `.png` bitmaps, or `.nii.gz` volumes) from `Save processed image`, clear previous overlay volumes/meshes on repeated runs instead of stacking stale layers, and align initial `#command` with `#moreCommands` option 0.
  - **easy-mp2rage**: Auto-preview `UNI` (or the first loaded image) immediately on example load and file ingest, pass `{ module_or_path }` to `wasm-bindgen` init to eliminate deprecation warnings, and wrap filenames cleanly in `#filetable` without breaking extensions.
  - **lcmodel**: Render an immediate unfitted raw spectrum SVG preview on load for single-voxel, group, MEGA-PRESS, and `.RAW` inputs without mutating WASM dataset state, while preserving T1 voxel localization and MRSI views.
  - **tumor-kinetics**: Center the `Longitudinal change map` preview on the peak-lesion axial slice and overlay it on the p2–p98 normalized reference T1c volume when provided, keeping exported NIfTI bytes and numerical metrics unchanged.

- b5f1b77: Keep the last voxel's value when opening a signed 64-bit NIfTI image. The viewer previously showed zero there.
- f7e76cd: Fix EEG trace clicks not triggering Electrical Source Imaging (ESI) when pointer jitter or overlapping channel rows cause uPlot to suppress click events, retry deferred ESI volume creation once MRI volumes finish loading, and show status guidance when ESI is enabled.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
