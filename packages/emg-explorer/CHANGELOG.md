# @neurodesk/emg-explorer

## 0.2.20261224

### Minor Changes

- 847265a: Add EMG Explorer (`emg-explorer` / `@neurodesk/emg-explorer`) for client-side surface EMG conditioning (zero-phase Butterworth bandpass and optional 50/60 Hz IIR notch), RMS/rectified-LP/Hilbert amplitude envelopes, dropout-safe TKEO burst onset/offset detection, and contiguous Welch PSD spectral fatigue tracking, verified against SciPy 1.15.2 on two CC BY 4.0 real human sEMG datasets.

### Patch Changes

- c24e161: Add portable zero-dependency cross-platform Node.js CLI binaries, `--report` JSON output, validation checks, and standalone release workflows for Tumor Kinetics, PET Kinetics, Micro-CT Bone, EMG Explorer, FRAP Kinetics, and FLIM Phasor.
