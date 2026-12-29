# @neurodesk/emg-explorer

## 0.2.20261230

### Patch Changes

- d40297a: Fix real-world EEG and sEMG edge cases:

  - **EEG Explorer**: Trim constant trailing EDF/BDF record padding shared across all EEG channels, require sustained flatline runs to cover at least 5% of the recording before failing QC (logging the triggering interval), skip degenerate-calibration separator channels (such as CHB-MIT `"-"`) as non-EEG with a warning, accept UTF-8 `"µV"`/`"μV"` header units decoded as Latin-1 (and name unrecognized units on load errors), fix automatic focus-channel selection when bad channels are present, validate spatial reference availability before filtering, and switch bipolar or single-channel recordings to "As recorded" on load.
  - **EMG Explorer**: Auto-detect voltage units (`[V]`, `(mV)`, `(µV)`) when all signal channel headers declare the same unit (keeping the fallback unit and warning when only some channels declare a unit, when units are mixed, or when an explicit unit conflicts), exclude duplicate multi-sensor time columns (bracketed time units with `.N`/`_N` suffixes, and steadily increasing `time`/`timestamp`/`time_s`/`time_ms` suffixed columns without dropping muscle channels like `T_1`/`T.1`), accept uniformly rounded timestamps when resolution/duration <= 0.5% while asking for an explicit sample rate on coarser grids and letting explicit rates override irregular time columns with a warning, fall back to Windows-1252 when decoding non-UTF-8 CSV/TXT files while naming bad rows and encoding, and preserve recording time origins (`timeOriginSec`) across exported bursts, fatigue, envelope tables, and plots.
  - **VIDEPE**: Accept BrainVision `.vhdr`/`.eeg` pairs with differing base names when the header's `[Common Infos] DataFile` entry matches the supplied `.eeg` file (case-insensitively, expanding BrainVision's `$b` placeholder).

## 0.2.20261224

### Minor Changes

- 847265a: Add EMG Explorer (`emg-explorer` / `@neurodesk/emg-explorer`) for client-side surface EMG conditioning (zero-phase Butterworth bandpass and optional 50/60 Hz IIR notch), RMS/rectified-LP/Hilbert amplitude envelopes, dropout-safe TKEO burst onset/offset detection, and contiguous Welch PSD spectral fatigue tracking, verified against SciPy 1.15.2 on two CC BY 4.0 real human sEMG datasets.

### Patch Changes

- c24e161: Add portable zero-dependency cross-platform Node.js CLI binaries, `--report` JSON output, validation checks, and standalone release workflows for Tumor Kinetics, PET Kinetics, Micro-CT Bone, EMG Explorer, FRAP Kinetics, and FLIM Phasor.
