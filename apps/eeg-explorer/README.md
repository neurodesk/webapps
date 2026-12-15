# EEG Explorer

Browser-based quantitative EEG inspection, spectral analysis, and scalp topographic mapping for EDF/EDF+ and 24-bit BioSemi BDF/BDF+ recordings, executing locally in a Web Worker with zero server uploads.

## Capabilities

- **Binary EDF/EDF+/BDF/BDF+ reader:** Latin-1 header decoding, 16-bit EDF & 24-bit BDF calibration, EDF+/BDF+ TAL annotations & `EDF+D` discontinuity detection, BioSemi Status trigger extraction, streaming size-capped `.gz` support, and privacy stripping of patient/recording header IDs.
- **Preprocessing & QC:** Unified zero-phase Butterworth bandpass + IIR notch `sosfiltfilt` in `Float64`, pre-CAR channel QC (sustained flatline runs, rail clipping, raw pre-filter line-noise ratio, robust log-RMS outlier detection), and spatial re-referencing (CAR excluding flagged channels, as recorded, linked mastoids, or vertex `Cz`).
- **Spectral & Topographic Outputs:** Welch PSD (via `@neurodesk/webapp-components/fft` radix-2 + Bluestein), exact fractional-edge band power (`δ 1–4`, `θ 4–8`, `α 8–13`, `β 13–30`, `γ 30–45 Hz`), interior-peak IAF + CoG, SEF95, STFT spectrogram, and Perrin et al. (1989) spherical spline 10-10 scalp topomaps.

## Verification

- Offline package unit tests (with committed SciPy reference fixture): `pnpm --filter @neurodesk/eeg-explorer test`
- Independent 3-suite Python/SciPy reference verifier (synthetic + real CC0 `ds003775` EDF & `ds002778` BDF): `python3 packages/eeg-explorer/validation/verify_reference.py`
- App unit tests, lint, production build & Playwright e2e: `pnpm --filter eeg-explorer test && pnpm --filter eeg-explorer lint && pnpm --filter eeg-explorer build && pnpm --filter eeg-explorer test:e2e`
