# EEG Explorer Numerical Verification

Independent verification of `@neurodesk/eeg-explorer` (`packages/eeg-explorer`) against `scipy.signal` (`butter`, `iirnotch`, `sosfiltfilt`, `welch`, `spectrogram`) and an independent Perrin (1989) spherical spline linear solver across synthetic edge regimes and two real CC0 human resting-state EEG recordings.

## Summary of Results

1. **Suite 1 — Live SciPy synthetic recomputation & offline fixture (`packages/eeg-explorer/test/fixtures/scipy-reference.json`):**
   - `verify_reference.py` recomputes the synthetic benchmark live with `scipy.signal` (`butter`, `iirnotch`, `sosfiltfilt`, `welch`, `spectrogram`) and an independent Perrin (1989) Legendre solver (`--write-fixture` regenerates the fixture deterministically), verifying `< 1e-11` agreement with `scipy-reference.json`.
   - Combined 4th-order Butterworth bandpass (`0.5–70 Hz`) + `50 Hz` notch (`Q = 30`) `sosfiltfilt` on a `500 Hz` multi-tone signal with `20 mV` DC offset matches `scipy.signal.sosfiltfilt` to `< 1e-10` relative L2 error.
   - Odd-order 3rd-order low-pass (`25 Hz`) matches SciPy's exact `padlen = 12` (with origin zero/pole adjustment) on a 13-sample signal to `< 1e-9`.
   - Non-power-of-2 Welch PSD (`nperseg = 1000` via `@neurodesk/webapp-components/fft` Bluestein FFT) matches `scipy.signal.welch` to `< 1e-10`; STFT spectrogram matches `scipy.signal.spectrogram` within Float32 storage precision (`< 1e-6`).
   - Perrin spherical spline (`m = 4, N = 50`) achieves `< 1e-10` exact electrode interpolation at `lambda = 0`, `< 1e-10` constant-field reproduction, `< 1e-12` `sum(c) = 0`, and `< 1e-9` agreement with independent NumPy solve at `lambda = 1e-8`.
2. **Suite 2 — Real CC0 64-channel 1024 Hz Eyes-Closed EDF (`OpenNeuro ds003775@1.2.1`, `12 s` lossless slice `t = 30–42 s`, `0.5–70 Hz`, `50 Hz` notch, CAR):**
   - Full 64-channel pipeline runs in **`1.22 s`** in Node (`64/64` good channels, `64/64` 10-10 mapped, `0` false-positive flatline flags on `F7`/`FT7`; CAR pool verified independently in Python).
   - Whole-scalp medians: `RMS = 7.07 µV`, `delta = 14.36%`, `theta = 11.63%`, `alpha = 64.41%` (`O1 = 86.24%`, `Oz = 85.47%`, `O2 = 86.44%`), `beta = 8.93%`, `gamma = 1.20%`, `IAF peak = 10.37 Hz` (`64/64` channels).
   - Across all 64 EEG channels vs independent Python/SciPy pipeline: **`Welch L2 = 1.22 × 10⁻⁹`**, **`band = 5.92 × 10⁻¹⁰`**, **`IAF_peak = 1.01 × 10⁻¹¹ Hz`**, **`CoG = 2.95 × 10⁻¹² Hz`**, **`SEF95 = 1.08 × 10⁻⁹ Hz`**, **`Perrin_alpha = 3.82 × 10⁻⁶%`**.
3. **Suite 3 — Real CC0 41-channel 512 Hz 24-bit BioSemi Resting-State BDF (`OpenNeuro ds002778@1.0.5`, `16 s` lossless slice `t = 30–46 s`, `0.5–70 Hz`, `60 Hz` notch, CAR):**
   - Full 41-channel pipeline runs in **`0.58 s`** in Node (`32/32` good scalp EEG channels, `32/32` 10-10 mapped, `9` non-EEG `EXG1–8` + `Status` channels separated from CAR and topomap; CAR pool verified independently in Python).
   - Whole-scalp medians: `RMS = 12.13 µV`, `delta = 60.32%`, `theta = 6.35%`, `alpha = 13.70%` (`O2 = 23.10%`), `beta = 15.06%`, `gamma = 4.38%`.
   - Across all 32 scalp EEG channels vs independent Python/SciPy pipeline: **`Welch L2 = 1.61 × 10⁻¹⁰`**, **`band = 7.30 × 10⁻¹¹`**, **`IAF_peak = 2.70 × 10⁻¹² Hz`**, **`CoG = 3.55 × 10⁻¹² Hz`**, **`SEF95 = 2.48 × 10⁻¹⁰ Hz`**, **`Perrin_alpha = 9.53 × 10⁻⁷%`**.

## Reproduction

```bash
python3 packages/eeg-explorer/validation/verify_reference.py
```

### Verbatim Verification Output

```text
=== Suite 1: Live SciPy synthetic reference + offline fixture + JS package tests ===
  Live SciPy recomputation matches committed scipy-reference.json to < 1e-11.
✔ Exact offline parity with SciPy reference fixture (Butterworth BP+notch sosfiltfilt, odd-order LP padlen, non-pow2 Welch, STFT, Perrin spline) (22.858447ms)
✔ EDF/BDF parser handles Latin-1 µV, negative slope, numRecords=-1, 24-bit BDF + Status triggers, privacy stripping, and error guards (6.814654ms)
✔ EDF+ TAL parser handles UTF-8, durations, multiple labels, fractional onset, EDF+D gaps/overlaps, and gap-spanning window errors (1.616062ms)
✔ Montage classification, QC sustained-flatline rule, fractional band integration, and IAF prominence guard (4.262681ms)
✔ End-to-end analyzeEegRecording runs CAR excluding bad channels, generates topomap & SVGs, and rejects unavailable mastoid/Cz references (140.772568ms)
✔ Regression tests for adversarial review findings: ill-conditioned filter, montage/bipolar/non-EEG, Cz reference, bad-channel topomap guard, coarse CoG/SEF95, and EDF+ timing (205.45399ms)
ℹ tests 6 | pass 6 | fail 0

=== Suite 2: Real CC0 64-ch 1024 Hz Eyes-Closed EDF (OpenNeuro ds003775@1.2.1) ===
JS Node runtime: 1.22s | format=EDF | fs=1024 Hz | dur=12.0s | eeg=64 (good=64, bad=0, mapped1010=64, nonEeg=0)
  Medians: RMS=7.07 uV | delta=14.36% | theta=11.63% | alpha=64.41% | beta=8.93% | gamma=1.20% | IAF_peak=10.36605686046246 Hz (n=64)
  JS vs SciPy across all 64 EEG channels: Welch L2=1.22e-09, band=5.92e-10, IAF_peak=1.01e-11 Hz, CoG=2.95e-12 Hz, SEF95=1.08e-09 Hz, Perrin_alpha=3.82e-06%
  Channel O1: RMS=14.38 uV, status=good, alpha_rel=86.24%, IAF_peak=10.257534357833741, CoG=10.23 Hz
  Channel Oz: RMS=12.92 uV, status=good, alpha_rel=85.47%, IAF_peak=10.448719913966087, CoG=10.35 Hz
  Channel O2: RMS=15.30 uV, status=good, alpha_rel=86.44%, IAF_peak=10.407641401597054, CoG=10.33 Hz

=== Suite 3: Real CC0 41-ch 512 Hz 24-bit Resting-State BDF (OpenNeuro ds002778@1.0.5) ===
JS Node runtime: 0.58s | format=BDF | fs=512 Hz | dur=16.0s | eeg=32 (good=32, bad=0, mapped1010=32, nonEeg=9)
  Medians: RMS=12.13 uV | delta=60.32% | theta=6.35% | alpha=13.70% | beta=15.06% | gamma=4.38% | IAF_peak=10.813529203986084 Hz (n=6)
  JS vs SciPy across all 32 EEG channels: Welch L2=1.61e-10, band=7.30e-11, IAF_peak=2.70e-12 Hz, CoG=3.55e-12 Hz, SEF95=2.48e-10 Hz, Perrin_alpha=9.53e-07%

ALL EEG EXPLORER REFERENCE VERIFICATION CHECKS PASSED.
```
