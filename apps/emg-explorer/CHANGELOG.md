# emg-explorer

## 0.2.20261230

### Patch Changes

- d40297a: Fix real-world EEG and sEMG edge cases:

  - **EEG Explorer**: Trim constant trailing EDF/BDF record padding shared across all EEG channels, require sustained flatline runs to cover at least 5% of the recording before failing QC (logging the triggering interval), skip degenerate-calibration separator channels (such as CHB-MIT `"-"`) as non-EEG with a warning, accept UTF-8 `"µV"`/`"μV"` header units decoded as Latin-1 (and name unrecognized units on load errors), fix automatic focus-channel selection when bad channels are present, validate spatial reference availability before filtering, and switch bipolar or single-channel recordings to "As recorded" on load.
  - **EMG Explorer**: Auto-detect voltage units (`[V]`, `(mV)`, `(µV)`) when all signal channel headers declare the same unit (keeping the fallback unit and warning when only some channels declare a unit, when units are mixed, or when an explicit unit conflicts), exclude duplicate multi-sensor time columns (bracketed time units with `.N`/`_N` suffixes, and steadily increasing `time`/`timestamp`/`time_s`/`time_ms` suffixed columns without dropping muscle channels like `T_1`/`T.1`), accept uniformly rounded timestamps when resolution/duration <= 0.5% while asking for an explicit sample rate on coarser grids and letting explicit rates override irregular time columns with a warning, fall back to Windows-1252 when decoding non-UTF-8 CSV/TXT files while naming bad rows and encoding, and preserve recording time origins (`timeOriginSec`) across exported bursts, fatigue, envelope tables, and plots.
  - **VIDEPE**: Accept BrainVision `.vhdr`/`.eeg` pairs with differing base names when the header's `[Common Infos] DataFile` entry matches the supplied `.eeg` file (case-insensitively, expanding BrainVision's `$b` placeholder).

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
- Updated dependencies [d40297a]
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
  - @neurodesk/emg-explorer@0.2.20261230

## 0.2.20261224

### Minor Changes

- 847265a: Add EMG Explorer (`emg-explorer` / `@neurodesk/emg-explorer`) for client-side surface EMG conditioning (zero-phase Butterworth bandpass and optional 50/60 Hz IIR notch), RMS/rectified-LP/Hilbert amplitude envelopes, dropout-safe TKEO burst onset/offset detection, and contiguous Welch PSD spectral fatigue tracking, verified against SciPy 1.15.2 on two CC BY 4.0 real human sEMG datasets.

### Patch Changes

- Updated dependencies [847265a]
- Updated dependencies [c24e161]
  - @neurodesk/emg-explorer@0.2.20261224
